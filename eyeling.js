'use strict';

(function(){
  const __outerRequire = (typeof require === "function") ? require : null;
  const __outerModule = (typeof module !== "undefined") ? module : null;
  const __outerSelf = (typeof self !== "undefined") ? self : null;
  const __modules = Object.create(null);
  const __cache = Object.create(null);

  // ---- bundled modules ----
  __modules["lib/builtins.js"] = function(require, module, exports){
/**
 * Eyeling Reasoner — builtins
 *
 * Builtin evaluation plus shared literal/number/string helpers.
 * This module is initialized by lib/engine.js via makeBuiltins(deps).
 */
'use strict';

const {
  RDF_NS,
  RDFS_NS,
  OWL_NS,
  XSD_NS,
  CRYPTO_NS,
  MATH_NS,
  TIME_NS,
  LIST_NS,
  LOG_NS,
  STRING_NS,
  DT_NS,
  Literal,
  Iri,
  Var,
  Blank,
  ListTerm,
  OpenListTerm,
  GraphTerm,
  Triple,
  Rule,
  internIri,
  internLiteral,
  PrefixEnv,
  literalParts,
  copyQuotedGraphMetadata,
  isInternalBlankVarName,
  internalBlankVarSuffix,
} = require('./prelude');

const { decodeN3StringEscapes } = require('./lexer');
const { termToN3 } = require('./printing');
const trace = require('./trace');
const time = require('./time');
const deref = require('./deref');

let nodeCrypto = null;
try {
  if (typeof require === 'function') nodeCrypto = require('crypto');
} catch (_) {}

//
// Hot caches (moved from engine.js)
//
const __parseNumCache = new Map(); // lit string -> number|null
const __parseIntCache = new Map(); // lit string -> bigint|null
const __parseNumericInfoCache = new Map(); // lit string -> info|null

// Avoid caching extremely large numeric literals.
// Caching them retains giant strings/BigInts in global Maps and can cause OOM.
const MAX_NUMERIC_CACHE_KEY_LEN = 1024;

// Safety cap for BigInt exponentiation results.
// Prevents accidental creation of enormous integers that would OOM the process.
// (Ackermann(4,2) is ~65k bits, so well below this.)
const MAX_BIGINT_POW_RESULT_BITS = 2_000_000n;

function __emptySubst() {
  return Object.create(null);
}

function __cloneSubst(subst) {
  if (!subst) return __emptySubst();
  const out = Object.create(null);
  for (const k in subst) {
    if (Object.prototype.hasOwnProperty.call(subst, k)) out[k] = subst[k];
  }
  return out;
}

function __useNumericCacheKey(key) {
  return typeof key === 'string' && key.length <= MAX_NUMERIC_CACHE_KEY_LEN;
}

// ---------------------------------------------------------------------------
// Custom builtin registry
// ---------------------------------------------------------------------------
const __customBuiltinHandlers = new Map(); // predicate IRI -> evaluator(ctx) => deltas[]
const __loadedBuiltinModuleIds = new Set();

function __validateBuiltinIri(iri) {
  if (typeof iri !== 'string' || !iri) {
    throw new TypeError('Custom builtin IRI must be a non-empty string');
  }
}

function registerBuiltin(iri, handler) {
  __validateBuiltinIri(iri);
  if (typeof handler !== 'function') {
    throw new TypeError(`Custom builtin ${iri} must be registered with a function handler`);
  }

  const wrapped = function builtinResultWrapper(ctx) {
    const out = handler(ctx);
    __assertBuiltinHandlerResult(iri, out);
    return out;
  };

  __customBuiltinHandlers.set(iri, wrapped);
  return wrapped;
}

function unregisterBuiltin(iri) {
  return __customBuiltinHandlers.delete(iri);
}

function listBuiltinIris() {
  return Array.from(__customBuiltinHandlers.keys()).sort();
}

let __builtinApiSingleton = null;

function __freezeBuiltinApi(api) {
  Object.freeze(api.terms);
  Object.freeze(api.ns);
  return Object.freeze(api);
}

function __assertBuiltinHandlerResult(iri, out) {
  if (out == null) return;
  if (!Array.isArray(out)) {
    throw new TypeError(`Custom builtin ${iri} must return an array of substitution deltas`);
  }
  for (const delta of out) {
    if (!delta || typeof delta !== 'object' || Array.isArray(delta)) {
      throw new TypeError(`Custom builtin ${iri} must return an array of substitution deltas`);
    }
  }
}

function collectVarNamesInTerm(t, acc) {
  if (t instanceof Var) {
    acc.add(t.name);
    return;
  }
  if (t instanceof ListTerm) {
    for (const e of t.elems) collectVarNamesInTerm(e, acc);
    return;
  }
  if (t instanceof OpenListTerm) {
    for (const e of t.prefix) collectVarNamesInTerm(e, acc);
    acc.add(t.tailVar);
    return;
  }
  if (t instanceof GraphTerm) {
    for (const tr of t.triples) collectVarNamesInTriple(tr, acc);
  }
}

function collectVarNamesInTriple(tr, acc) {
  collectVarNamesInTerm(tr.s, acc);
  collectVarNamesInTerm(tr.p, acc);
  collectVarNamesInTerm(tr.o, acc);
}

function cloneSubstWithMappedKeys(subst, keyMap, externalizeTerm) {
  const out = Object.create(null);
  for (const [key, val] of Object.entries(subst || {})) {
    out[keyMap.get(key) || key] = externalizeTerm ? externalizeTerm(val) : val;
  }
  return out;
}

function hasInternalBlankVarInSubst(subst) {
  for (const key of Object.keys(subst || {})) {
    if (isInternalBlankVarName(key)) return true;
  }
  return false;
}

function makeCustomBuiltinPublicBridge(goal, subst) {
  const used = new Set(Object.keys(subst || {}).filter((name) => !isInternalBlankVarName(name)));
  collectVarNamesInTriple(goal, used);
  for (const name of Array.from(used)) {
    if (isInternalBlankVarName(name)) used.delete(name);
  }

  const internalNames = new Set();
  collectVarNamesInTriple(goal, internalNames);
  for (const key of Object.keys(subst || {})) internalNames.add(key);
  for (const name of Array.from(internalNames)) {
    if (!isInternalBlankVarName(name)) internalNames.delete(name);
  }

  if (internalNames.size === 0 && !hasInternalBlankVarInSubst(subst)) return null;

  const internalToPublic = new Map();
  const publicToInternal = new Map();

  function allocatePublicName(internalName) {
    const suffix = internalBlankVarSuffix(internalName) || String(internalToPublic.size + 1);
    const base = /^[$A-Za-z_][0-9A-Za-z_]*$/u.test(`_b${suffix}`) ? `_b${suffix}` : `_b${internalToPublic.size + 1}`;
    let name = base;
    let n = 1;
    while (used.has(name) || publicToInternal.has(name)) {
      n += 1;
      name = `${base}_${n}`;
    }
    used.add(name);
    internalToPublic.set(internalName, name);
    publicToInternal.set(name, internalName);
    return name;
  }

  for (const name of internalNames) allocatePublicName(name);

  function externalName(name) {
    if (!isInternalBlankVarName(name)) return name;
    return internalToPublic.get(name) || allocatePublicName(name);
  }

  function externalizeTerm(t) {
    if (t instanceof Var) return new Var(externalName(t.name));
    if (t instanceof ListTerm) return new ListTerm(t.elems.map(externalizeTerm));
    if (t instanceof OpenListTerm) return new OpenListTerm(t.prefix.map(externalizeTerm), externalName(t.tailVar));
    if (t instanceof GraphTerm) {
      const triples = t.triples.map((tr) => new Triple(externalizeTerm(tr.s), externalizeTerm(tr.p), externalizeTerm(tr.o)));
      return copyQuotedGraphMetadata(t, new GraphTerm(triples));
    }
    return t;
  }

  function internalizeTerm(t) {
    if (t instanceof Var) return new Var(publicToInternal.get(t.name) || t.name);
    if (t instanceof ListTerm) return new ListTerm(t.elems.map(internalizeTerm));
    if (t instanceof OpenListTerm) return new OpenListTerm(t.prefix.map(internalizeTerm), publicToInternal.get(t.tailVar) || t.tailVar);
    if (t instanceof GraphTerm) {
      const triples = t.triples.map((tr) => new Triple(internalizeTerm(tr.s), internalizeTerm(tr.p), internalizeTerm(tr.o)));
      return copyQuotedGraphMetadata(t, new GraphTerm(triples));
    }
    return t;
  }

  function internalizeDelta(delta) {
    const out = Object.create(null);
    for (const [key, val] of Object.entries(delta || {})) {
      out[publicToInternal.get(key) || key] = internalizeTerm(val);
    }
    return out;
  }

  return {
    goal: new Triple(externalizeTerm(goal.s), externalizeTerm(goal.p), externalizeTerm(goal.o)),
    subst: cloneSubstWithMappedKeys(subst, internalToPublic, externalizeTerm),
    internalizeResults(out) {
      if (out == null) return out;
      return out.map(internalizeDelta);
    },
  };
}

function apiTermToN3(term, prefixes = PrefixEnv.newDefault()) {
  return termToN3(term, prefixes || PrefixEnv.newDefault());
}

function __buildBuiltinRegistrationApi() {
  if (__builtinApiSingleton) return __builtinApiSingleton;

  const api = {
    registerBuiltin,
    unregisterBuiltin,
    listBuiltinIris,
    internIri,
    internLiteral,
    literalParts,
    termToJsString,
    termToJsStringDecoded,
    termToN3: apiTermToN3,
    iriValue,
    unifyTerm,
    applySubstTerm,
    applySubstTriple,
    proveGoals,
    isGroundTerm,
    computeConclusionFromFormula,
    skolemIriFromGroundTerm,
    parseBooleanLiteralInfo,
    parseNumericLiteralInfo,
    parseXsdDecimalToBigIntScale,
    pow10n,
    normalizeLiteralForFastKey,
    literalsEquivalentAsXsdString,
    materializeRdfLists,
    terms: { Literal, Iri, Var, Blank, ListTerm, OpenListTerm, GraphTerm, Triple, Rule },
    ns: { RDF_NS, XSD_NS, CRYPTO_NS, MATH_NS, TIME_NS, LIST_NS, LOG_NS, STRING_NS, DT_NS },
  };

  __builtinApiSingleton = __freezeBuiltinApi(api);
  return __builtinApiSingleton;
}

function registerBuiltinModule(mod, origin = '<builtin-module>') {
  if (!mod) throw new TypeError(`Builtin module ${origin} did not export anything`);

  const api = __buildBuiltinRegistrationApi();

  if (typeof mod === 'function') {
    mod(api);
    return true;
  }

  if (typeof mod.register === 'function') {
    mod.register(api);
    return true;
  }

  const candidates = [];
  if (mod && typeof mod.builtins === 'object' && mod.builtins) candidates.push(mod.builtins);
  if (mod && typeof mod.default === 'object' && mod.default) candidates.push(mod.default);
  candidates.push(mod);

  let registeredAny = false;
  for (const obj of candidates) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue;
    for (const [iri, handler] of Object.entries(obj)) {
      if (typeof handler !== 'function') continue;
      registerBuiltin(iri, handler);
      registeredAny = true;
    }
    if (registeredAny) return true;
  }

  throw new TypeError(
    `Builtin module ${origin} must export a function, a { register() } object, or an object mapping predicate IRIs to handlers`,
  );
}

function loadBuiltinModule(specifier, options = {}) {
  if (typeof require !== 'function') {
    throw new Error('Custom builtin modules can only be loaded when require() is available');
  }
  if (typeof specifier !== 'string' || !specifier) {
    throw new TypeError('Builtin module specifier must be a non-empty string');
  }

  const path = require('node:path');
  const resolved = options && options.resolveFrom ? path.resolve(options.resolveFrom, specifier) : specifier;
  const moduleId = String(resolved);
  if (__loadedBuiltinModuleIds.has(moduleId)) return moduleId;

  const loaded = require(resolved);
  registerBuiltinModule(loaded, moduleId);
  __loadedBuiltinModuleIds.add(moduleId);
  return moduleId;
}

function __evalRegisteredBuiltin(pv, goal, subst, facts, backRules, depth, varGen, maxResults) {
  const handler = __customBuiltinHandlers.get(pv);
  if (typeof handler !== 'function') return null;

  const bridge = makeCustomBuiltinPublicBridge(goal, subst);
  const ctx = {
    iri: pv,
    goal: bridge ? bridge.goal : goal,
    subst: bridge ? bridge.subst : subst,
    facts,
    backRules,
    depth,
    varGen,
    maxResults,
    api: __buildBuiltinRegistrationApi(),
  };

  try {
    const raw = handler(ctx);
    const out = bridge ? bridge.internalizeResults(raw) : raw;
    if (out == null) return [];
    __assertBuiltinHandlerResult(pv, out);
    return out;
  } catch (err) {
    if (err && typeof err === 'object' && typeof err.message === 'string') {
      err.message = `Error in custom builtin ${pv}: ${err.message}`;
    }
    throw err;
  }
}

//
// Engine hooks (injected once by makeBuiltins)
//
let applySubstTerm;
let applySubstTriple;
let unifyTerm;
let unifyTermListAppend;
let termsEqual;
let proveGoals;
let isGroundTerm;
let iriValue;
let skolemIriFromGroundTerm;
let computeConclusionFromFormula;
let getSuperRestrictedMode;
// Optional hooks from engine for fact indexing & strict numeric equality
let termFastKey;
let ensureFactIndexes;
let termsEqualNoIntDecimal;

function makeBuiltins(deps) {
  applySubstTerm = deps.applySubstTerm;
  applySubstTriple = deps.applySubstTriple;
  unifyTerm = deps.unifyTerm;
  unifyTermListAppend = deps.unifyTermListAppend;
  termsEqual = deps.termsEqual;
  proveGoals = deps.proveGoals;
  isGroundTerm = deps.isGroundTerm;
  iriValue = deps.iriValue;
  skolemIriFromGroundTerm = deps.skolemIriFromGroundTerm;
  computeConclusionFromFormula = deps.computeConclusionFromFormula;
  getSuperRestrictedMode = deps.getSuperRestrictedMode;
  termFastKey = deps.termFastKey;
  ensureFactIndexes = deps.ensureFactIndexes;
  termsEqualNoIntDecimal = deps.termsEqualNoIntDecimal;
  return { evalBuiltin, isBuiltinPred };
}

function __builtinCollectVarsInTerm(t, out) {
  if (t instanceof Var) {
    out.add(t.name);
    return;
  }
  if (t instanceof ListTerm) {
    for (const e of t.elems) __builtinCollectVarsInTerm(e, out);
    return;
  }
  if (t instanceof OpenListTerm) {
    for (const e of t.prefix) __builtinCollectVarsInTerm(e, out);
    out.add(t.tailVar);
    return;
  }
  if (t instanceof GraphTerm) {
    for (const tr of t.triples) __builtinCollectVarsInTriple(tr, out);
  }
}

function __builtinCollectVarsInTriple(tr, out) {
  __builtinCollectVarsInTerm(tr.s, out);
  __builtinCollectVarsInTerm(tr.p, out);
  __builtinCollectVarsInTerm(tr.o, out);
}

function __isRuleFormulaLikeTerm(t) {
  return t instanceof GraphTerm || (t instanceof Literal && (t.value === 'true' || t.value === 'false'));
}

function __expandScopedVarPredicateGoals(goals) {
  if (!Array.isArray(goals) || goals.length === 0) return [{ goals, bind: null }];

  let variants = [{ goals: goals.slice(), bind: null }];
  const impliesIri = internIri(LOG_NS + 'implies');

  for (let i = 0; i < goals.length; i++) {
    const tr = goals[i];
    if (!(tr.p instanceof Var)) continue;
    if (!__isRuleFormulaLikeTerm(tr.s) && !__isRuleFormulaLikeTerm(tr.o)) continue;

    const next = variants.slice();
    for (const v of variants) {
      const altGoals = v.goals.slice();
      altGoals[i] = new Triple(altGoals[i].s, impliesIri, altGoals[i].o);
      const altBind = { ...(v.bind || {}), [tr.p.name]: impliesIri };
      next.push({ goals: altGoals, bind: altBind });
    }
    variants = next;
  }
  return variants;
}

function __builtinCollectVarsInTriples(triples, out) {
  for (const tr of triples) __builtinCollectVarsInTriple(tr, out);
}

function __existentializeBlankTerm(t, mapping, varGen, localBlankLabels) {
  if (t instanceof Blank) {
    if (localBlankLabels instanceof Set && !localBlankLabels.has(t.label)) return t;
    let v = mapping[t.label];
    if (v === undefined) {
      const n = Array.isArray(varGen) && typeof varGen[0] === 'number' ? varGen[0]++ : Object.keys(mapping).length + 1;
      v = new Var(`__qb_${n}`);
      mapping[t.label] = v;
    }
    return v;
  }
  if (t instanceof ListTerm) {
    let changed = false;
    const elems = t.elems.map((elem) => {
      const elem2 = __existentializeBlankTerm(elem, mapping, varGen, localBlankLabels);
      if (elem2 !== elem) changed = true;
      return elem2;
    });
    return changed ? new ListTerm(elems) : t;
  }
  if (t instanceof OpenListTerm) {
    let changed = false;
    const prefix = t.prefix.map((elem) => {
      const elem2 = __existentializeBlankTerm(elem, mapping, varGen, localBlankLabels);
      if (elem2 !== elem) changed = true;
      return elem2;
    });
    return changed ? new OpenListTerm(prefix, t.tailVar) : t;
  }
  if (t instanceof GraphTerm) {
    const nestedLocalBlankLabels =
      Object.prototype.hasOwnProperty.call(t, '__quotedLocalBlankLabels') && t.__quotedLocalBlankLabels instanceof Set
        ? t.__quotedLocalBlankLabels
        : localBlankLabels;
    let changed = false;
    const triples = t.triples.map((tr) => {
      const s2 = __existentializeBlankTerm(tr.s, mapping, varGen, nestedLocalBlankLabels);
      const p2 = __existentializeBlankTerm(tr.p, mapping, varGen, nestedLocalBlankLabels);
      const o2 = __existentializeBlankTerm(tr.o, mapping, varGen, nestedLocalBlankLabels);
      if (s2 !== tr.s || p2 !== tr.p || o2 !== tr.o) changed = true;
      return s2 === tr.s && p2 === tr.p && o2 === tr.o ? tr : new Triple(s2, p2, o2);
    });
    return changed ? copyQuotedGraphMetadata(t, new GraphTerm(triples)) : t;
  }
  return t;
}

function __existentializeBlankTriples(rawGraphOrTriples, varGen) {
  const triples =
    rawGraphOrTriples instanceof GraphTerm ? Array.from(rawGraphOrTriples.triples) : Array.from(rawGraphOrTriples);
  const localBlankLabels =
    rawGraphOrTriples instanceof GraphTerm &&
    Object.prototype.hasOwnProperty.call(rawGraphOrTriples, '__quotedLocalBlankLabels') &&
    rawGraphOrTriples.__quotedLocalBlankLabels instanceof Set
      ? rawGraphOrTriples.__quotedLocalBlankLabels
      : null;

  const mapping = Object.create(null);
  let changed = false;
  const out = triples.map((tr) => {
    const s2 = __existentializeBlankTerm(tr.s, mapping, varGen, localBlankLabels);
    const p2 = __existentializeBlankTerm(tr.p, mapping, varGen, localBlankLabels);
    const o2 = __existentializeBlankTerm(tr.o, mapping, varGen, localBlankLabels);
    if (s2 !== tr.s || p2 !== tr.p || o2 !== tr.o) changed = true;
    return s2 === tr.s && p2 === tr.p && o2 === tr.o ? tr : new Triple(s2, p2, o2);
  });
  return changed ? out : triples;
}

function __prepareQuotedPatternTriples(rawGraphOrTriples, subst, varGen) {
  const ex = __existentializeBlankTriples(rawGraphOrTriples, varGen);
  let changed = false;
  const out = ex.map((tr) => {
    const tr2 = applySubstTriple(tr, subst);
    if (tr2 !== tr) changed = true;
    return tr2;
  });
  return changed ? out : ex;
}

function literalHasLangTag(lit) {
  // True iff the literal is a quoted string literal with a language tag suffix,
  // e.g. "hello"@en or """hello"""@en.
  // (The parser rejects language tags combined with datatypes.)
  if (typeof lit !== 'string') return false;
  if (lit.indexOf('^^') >= 0) return false;
  if (!lit.startsWith('"')) return false;

  if (lit.startsWith('"""')) {
    const end = lit.lastIndexOf('"""');
    if (end < 0) return false;
    const after = end + 3;
    return after < lit.length && lit[after] === '@';
  }

  const lastQuote = lit.lastIndexOf('"');
  if (lastQuote < 0) return false;
  const after = lastQuote + 1;
  return after < lit.length && lit[after] === '@';
}

function isPlainStringLiteralValue(lit) {
  // Plain string literal: quoted, no datatype, no lang.
  if (typeof lit !== 'string') return false;
  if (lit.indexOf('^^') >= 0) return false;
  if (!isQuotedLexical(lit)) return false;
  return !literalHasLangTag(lit);
}

function literalsEquivalentAsXsdString(aLit, bLit) {
  // Treat "abc" and "abc"^^xsd:string as equal, but do NOT conflate language-tagged strings.
  if (typeof aLit !== 'string' || typeof bLit !== 'string') return false;

  const [alex, adt] = literalParts(aLit);
  const [blex, bdt] = literalParts(bLit);
  if (alex !== blex) return false;

  const aPlain = adt === null && isPlainStringLiteralValue(aLit);
  const bPlain = bdt === null && isPlainStringLiteralValue(bLit);
  const aXsdStr = adt === XSD_NS + 'string';
  const bXsdStr = bdt === XSD_NS + 'string';

  return (aPlain && bXsdStr) || (bPlain && aXsdStr);
}

function normalizeLiteralForFastKey(lit) {
  // Canonicalize so that "abc" and "abc"^^xsd:string share the same index/dedup key.
  if (typeof lit !== 'string') return lit;
  const [lex, dt] = literalParts(lit);

  if (dt === XSD_NS + 'string') {
    return `${lex}^^<${XSD_NS}string>`;
  }
  if (dt === null && isPlainStringLiteralValue(lit)) {
    return `${lex}^^<${XSD_NS}string>`;
  }
  return lit;
}

// ---------------------------------------------------------------------------
// Fast-key helpers (used for cheap dedup/indexing)
// ---------------------------------------------------------------------------
// Note: the engine also has a richer termFastKey for indexing facts. Builtins
// Use these local helpers for purely syntactic fast-paths (e.g., dedup in log:conjunction)
// and keep them robust even if the engine changes.

function __termFastKeyLocal(t) {
  if (t instanceof Iri) return `I:${t.value}`;
  if (t instanceof Literal) return `L:${normalizeLiteralForFastKey(t.value)}`;
  return null;
}

function tripleFastKey(tr) {
  const ks = __termFastKeyLocal(tr.s);
  const kp = __termFastKeyLocal(tr.p);
  const ko = __termFastKeyLocal(tr.o);
  if (ks === null || kp === null || ko === null) return null;
  return `${ks}|${kp}|${ko}`;
}

function stripQuotes(lex) {
  if (typeof lex !== 'string') return lex;
  // Handle both short ('...' / "...") and long ('''...''' / """...""") forms.
  if (lex.length >= 6) {
    if (lex.startsWith('"""') && lex.endsWith('"""')) return lex.slice(3, -3);
    if (lex.startsWith("'''") && lex.endsWith("'''")) return lex.slice(3, -3);
  }
  if (lex.length >= 2) {
    const a = lex[0];
    const b = lex[lex.length - 1];
    if ((a === '"' && b === '"') || (a === "'" && b === "'")) return lex.slice(1, -1);
  }
  return lex;
}

function termToJsXsdStringNoLang(t) {
  // Strict xsd:string extraction *without* language tags.
  // Accept:
  //   - plain string literals ("...")
  //   - "..."^^xsd:string
  // Reject:
  //   - language-tagged strings ("..."@en)
  //   - any other datatype
  if (!(t instanceof Literal)) return null;
  if (literalHasLangTag(t.value)) return null;

  const [lex, dt] = literalParts(t.value);
  if (!isQuotedLexical(lex)) return null;
  if (dt !== null && dt !== XSD_NS + 'string' && dt !== 'xsd:string') return null;
  return decodeN3StringEscapes(stripQuotes(lex));
}

function termToJsString(t) {
  // Domain is xsd:string for SWAP/N3 string builtins (string:*).
  //
  // Per the N3 Builtins spec, when the domain is xsd:string we must be able to
  // cast *any* IRI or literal value (incl. numeric, boolean, dateTime, anyURI,
  // rdf:langString, and plain literals) to a string.
  //
  // We implement this as:
  //   - IRI    -> its IRI string
  //   - Literal:
  //       * quoted lexical form: decode N3/Turtle escapes and strip quotes
  //       * unquoted lexical form: use as-is (e.g., 1234, true, 1971-..., 1.23E4)
  //   - Everything else (blank nodes, lists, formulas, vars) -> fail
  if (t instanceof Iri) return t.value;
  if (!(t instanceof Literal)) return null;

  const [lex] = literalParts(t.value);

  if (isQuotedLexical(lex)) {
    // Interpret N3/Turtle string escapes (\" \n \uXXXX \UXXXXXXXX …)
    // to obtain the actual string value.
    return decodeN3StringEscapes(stripQuotes(lex));
  }

  // Unquoted lexical (numbers/booleans/dateTimes, etc.)
  return typeof lex === 'string' ? lex : String(lex);
}

function makeStringLiteral(str) {
  // JSON.stringify gives us a valid N3/Turtle-style quoted string
  // (with proper escaping for quotes, backslashes, newlines, …).
  return internLiteral(JSON.stringify(str));
}

function termToJsStringDecoded(t) {
  // Like termToJsString, but for short literals it *also* interprets escapes
  // (\" \n \uXXXX …) by attempting JSON.parse on the quoted lexical form.
  if (!(t instanceof Literal)) return null;
  const [lex] = literalParts(t.value);

  // Long strings: """ ... """ are taken verbatim.
  if (lex.length >= 6 && lex.startsWith('"""') && lex.endsWith('"""')) {
    return lex.slice(3, -3);
  }

  // Short strings: try to decode escapes (this makes "{\"a\":1}" usable too).
  if (lex.length >= 2 && lex[0] === '"' && lex[lex.length - 1] === '"') {
    try {
      return JSON.parse(lex);
    } catch {
      /* fall through */
    }
    return stripQuotes(lex);
  }

  return stripQuotes(lex);
}

// Small printf/sprintf subset for string:format.
// Supports: %% , %s, %d/%i/%u, %f/%F, %e/%E, %g/%G, %c and width/precision
// with - and 0 flags. Unsupported specifiers/flags fail the builtin.
function padLeft(str, width, ch) {
  return width > str.length ? ch.repeat(width - str.length) + str : str;
}

function padRight(str, width, ch) {
  return width > str.length ? str + ch.repeat(width - str.length) : str;
}

function applyPrintfWidth(str, width, left, ch) {
  if (width == null || width <= str.length) return str;
  return left ? padRight(str, width, ch) : padLeft(str, width, ch);
}

function applyPrintfNumericWidth(str, width, left, zero) {
  if (width == null || width <= str.length) return str;
  if (left) return padRight(str, width, ' ');
  const padChar = zero ? '0' : ' ';
  if (padChar === '0' && (str.startsWith('-') || str.startsWith('+'))) {
    return str[0] + padLeft(str.slice(1), width - 1, '0');
  }
  return padLeft(str, width, padChar);
}

function parsePrintfSpec(fmt, percentIndex) {
  let i = percentIndex + 1;
  if (i >= fmt.length) return null;
  if (fmt[i] === '%') return { conv: '%', next: i + 1 };

  let left = false;
  let zero = false;
  while (i < fmt.length) {
    const ch = fmt[i];
    if (ch === '-') {
      left = true;
      i++;
      continue;
    }
    if (ch === '0') {
      zero = true;
      i++;
      continue;
    }
    break;
  }

  let width = null;
  let widthStr = '';
  while (i < fmt.length && /[0-9]/.test(fmt[i])) widthStr += fmt[i++];
  if (widthStr) width = Number(widthStr);

  let precision = null;
  if (fmt[i] === '.') {
    i++;
    let p = '';
    while (i < fmt.length && /[0-9]/.test(fmt[i])) p += fmt[i++];
    precision = p === '' ? 0 : Number(p);
  }

  while (i < fmt.length && /[hlLztj]/.test(fmt[i])) i++;
  if (i >= fmt.length) return null;

  const conv = fmt[i];
  if (!'sdiufFeEgGc'.includes(conv)) return null;
  return { left, zero, width, precision, conv, next: i + 1 };
}

function trimPrintfGeneralLex(str) {
  return str
    .replace(/(\.\d*?[1-9])0+(e|$)/i, '$1$2')
    .replace(/\.0+(e|$)/i, '$1')
    .replace(/\.(e|$)/i, '$1');
}

function termToPrintfInteger(t) {
  const bi = parseIntLiteral(t);
  if (bi !== null) return bi;
  const info = parseNumericLiteralInfo(t);
  if (!info || info.kind !== 'number') return null;
  if (!Number.isFinite(info.value) || !Number.isInteger(info.value)) return null;
  return BigInt(info.value);
}

function termToPrintfNumber(t) {
  const info = parseNumericLiteralInfo(t);
  if (!info) return null;
  if (info.kind === 'bigint') return Number(info.value);
  return info.value;
}

function formatPrintfStringTerm(t, spec) {
  const value = t === undefined ? '' : termToFormatArgString(t);
  if (value === null) return null;
  const str = spec.precision == null ? value : value.slice(0, spec.precision);
  return applyPrintfWidth(str, spec.width, spec.left, ' ');
}

function formatPrintfIntegerTerm(t, spec, unsigned) {
  if (t === undefined) return null;
  let value = termToPrintfInteger(t);
  if (value === null) return null;
  if (unsigned && value < 0n) return null;
  const negative = value < 0n;
  if (negative) value = -value;
  let digits = value.toString();
  if (spec.precision != null) digits = digits.padStart(spec.precision, '0');
  const out = (negative ? '-' : '') + digits;
  return applyPrintfNumericWidth(out, spec.width, spec.left, spec.zero && spec.precision == null);
}

function formatPrintfFloatTerm(t, spec) {
  if (t === undefined) return null;
  const value = termToPrintfNumber(t);
  if (value === null || Number.isNaN(value)) return null;
  if (!Number.isFinite(value)) return applyPrintfNumericWidth(String(value), spec.width, spec.left, false);

  let out;
  switch (spec.conv) {
    case 'f':
    case 'F': {
      const precision = spec.precision == null ? 6 : spec.precision;
      out = value.toFixed(precision);
      break;
    }
    case 'e':
    case 'E': {
      const precision = spec.precision == null ? 6 : spec.precision;
      out = value.toExponential(precision);
      break;
    }
    case 'g':
    case 'G': {
      const precision = spec.precision == null ? 6 : Math.max(spec.precision, 1);
      out = trimPrintfGeneralLex(value.toPrecision(precision));
      break;
    }
    default:
      return null;
  }
  if (spec.conv === 'E' || spec.conv === 'F' || spec.conv === 'G') out = out.toUpperCase();
  return applyPrintfNumericWidth(out, spec.width, spec.left, spec.zero);
}

function formatPrintfCharTerm(t, spec) {
  if (t === undefined) return null;
  const value = termToPrintfInteger(t);
  if (value === null) return null;
  const codePoint = Number(value);
  if (!Number.isInteger(codePoint) || codePoint < 0 || !Number.isFinite(codePoint)) return null;
  try {
    return applyPrintfWidth(String.fromCodePoint(codePoint), spec.width, spec.left, ' ');
  } catch {
    return null;
  }
}

function simpleStringFormat(fmt, argTerms) {
  let out = '';
  let argIndex = 0;

  for (let i = 0; i < fmt.length; ) {
    if (fmt[i] !== '%') {
      out += fmt[i++];
      continue;
    }

    const spec = parsePrintfSpec(fmt, i);
    if (!spec) return null;
    i = spec.next;

    if (spec.conv === '%') {
      out += '%';
      continue;
    }

    const term = argIndex < argTerms.length ? argTerms[argIndex++] : undefined;
    let piece = null;
    switch (spec.conv) {
      case 's':
        piece = formatPrintfStringTerm(term, spec);
        break;
      case 'd':
      case 'i':
        piece = formatPrintfIntegerTerm(term, spec, false);
        break;
      case 'u':
        piece = formatPrintfIntegerTerm(term, spec, true);
        break;
      case 'f':
      case 'F':
      case 'e':
      case 'E':
      case 'g':
      case 'G':
        piece = formatPrintfFloatTerm(term, spec);
        break;
      case 'c':
        piece = formatPrintfCharTerm(term, spec);
        break;
      default:
        return null;
    }

    if (piece === null) return null;
    out += piece;
  }

  return out;
}

function termToFormatArgString(t) {
  const s = termToJsString(t);
  if (s !== null) return s;
  if (t instanceof Var) return null;
  return termToN3(t, PrefixEnv.newDefault());
}

// -----------------------------------------------------------------------------
// SWAP/N3 regex compatibility helper
// -----------------------------------------------------------------------------
function regexNeedsUnicodeMode(pattern) {
  // JS requires /u for Unicode property escapes and code point escapes.
  return /\\[pP]\{/.test(pattern) || /\\u\{/.test(pattern);
}

function sanitizeForUnicodeMode(pattern) {
  // In JS Unicode mode, “identity escapes” like \! are a SyntaxError.
  // In Perl-ish regexes they commonly mean “literal !”. So drop the redundant "\".
  // Keep escapes that are regex-syntax or are commonly needed in char classes.
  const KEEP = '^$\\.*+?()[]{}|/-';
  return pattern.replace(/\\([^A-Za-z0-9])/g, (m, ch) => {
    return KEEP.includes(ch) ? m : ch;
  });
}

function compileSwapRegex(pattern, extraFlags) {
  const needU = regexNeedsUnicodeMode(pattern);
  const flags = (extraFlags || '') + (needU ? 'u' : '');
  try {
    return new RegExp(pattern, flags);
  } catch {
    if (needU) {
      const p2 = sanitizeForUnicodeMode(pattern);
      if (p2 !== pattern) {
        try {
          return new RegExp(p2, flags);
        } catch {}
      }
    }
    return null;
  }
}

function expandSwapRegexReplacement(template, captures) {
  // SWAP/N3 examples use $1-style capture references, but tests also rely on
  // Perl-ish escaping in replacement strings: \\$ means a literal dollar sign
  // and \\ means a literal backslash.  JavaScript's replacement strings do not
  // interpret those escapes, so expand the replacement explicitly in a callback.
  let out = '';
  const text = String(template);

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];

    if (ch === '\\') {
      if (i + 1 < text.length && (text[i + 1] === '$' || text[i + 1] === '\\')) {
        out += text[++i];
      } else {
        out += ch;
      }
      continue;
    }

    if (ch === '$') {
      if (i + 1 < text.length && text[i + 1] === '$') {
        out += '$';
        i++;
        continue;
      }

      let j = i + 1;
      while (j < text.length && /[0-9]/.test(text[j])) j++;
      if (j > i + 1) {
        const digits = text.slice(i + 1, j);
        let chosen = null;
        for (let k = digits.length; k > 0; k--) {
          const n = Number(digits.slice(0, k));
          if (n > 0 && n < captures.length) {
            chosen = { n, len: k };
            break;
          }
        }
        if (chosen) {
          out += captures[chosen.n] == null ? '' : String(captures[chosen.n]);
          out += digits.slice(chosen.len);
        } else {
          out += '$' + digits;
        }
        i = j - 1;
        continue;
      }
    }

    out += ch;
  }

  return out;
}

// -----------------------------------------------------------------------------
// Strict numeric literal parsing for math: builtins
// -----------------------------------------------------------------------------
const XSD_DECIMAL_DT = XSD_NS + 'decimal';
const XSD_DOUBLE_DT = XSD_NS + 'double';
const XSD_FLOAT_DT = XSD_NS + 'float';
const XSD_INTEGER_DT = XSD_NS + 'integer';

const XSD_STRING_DT = XSD_NS + 'string';
const XSD_BOOLEAN_DT = XSD_NS + 'boolean';
const XSD_DATETIME_DT = XSD_NS + 'dateTime';
const XSD_DATETIME_STAMP_DT = XSD_NS + 'dateTimeStamp';
const XSD_HEX_BINARY_DT = XSD_NS + 'hexBinary';
const XSD_BASE64_BINARY_DT = XSD_NS + 'base64Binary';
const XSD_ANY_URI_DT = XSD_NS + 'anyURI';
const RDF_LANGSTRING_DT = RDF_NS + 'langString';
const RDF_PLAIN_LITERAL_DT = RDF_NS + 'PlainLiteral';
const RDF_XML_LITERAL_DT = RDF_NS + 'XMLLiteral';
const RDFS_LITERAL_DT = RDFS_NS + 'Literal';

const XSD_STRING_LIKE_DTS = new Set([
  XSD_STRING_DT,
  XSD_NS + 'normalizedString',
  XSD_NS + 'token',
  XSD_NS + 'language',
  XSD_NS + 'Name',
  XSD_NS + 'NCName',
  XSD_NS + 'NMTOKEN',
]);

const XSD_INTEGER_BOUNDS = new Map([
  [XSD_NS + 'nonPositiveInteger', [null, 0n]],
  [XSD_NS + 'negativeInteger', [null, -1n]],
  [XSD_NS + 'long', [-(2n ** 63n), 2n ** 63n - 1n]],
  [XSD_NS + 'int', [-(2n ** 31n), 2n ** 31n - 1n]],
  [XSD_NS + 'short', [-(2n ** 15n), 2n ** 15n - 1n]],
  [XSD_NS + 'byte', [-(2n ** 7n), 2n ** 7n - 1n]],
  [XSD_NS + 'nonNegativeInteger', [0n, null]],
  [XSD_NS + 'unsignedLong', [0n, 2n ** 64n - 1n]],
  [XSD_NS + 'unsignedInt', [0n, 2n ** 32n - 1n]],
  [XSD_NS + 'unsignedShort', [0n, 2n ** 16n - 1n]],
  [XSD_NS + 'unsignedByte', [0n, 2n ** 8n - 1n]],
  [XSD_NS + 'positiveInteger', [1n, null]],
]);

const XSD_DATATYPE_BUILTIN_DTS = new Set([
  RDF_LANGSTRING_DT,
  RDF_PLAIN_LITERAL_DT,
  RDF_XML_LITERAL_DT,
  RDFS_LITERAL_DT,
  XSD_STRING_DT,
  XSD_NS + 'normalizedString',
  XSD_NS + 'token',
  XSD_NS + 'language',
  XSD_NS + 'Name',
  XSD_NS + 'NCName',
  XSD_NS + 'NMTOKEN',
  XSD_BOOLEAN_DT,
  XSD_DECIMAL_DT,
  XSD_INTEGER_DT,
  XSD_FLOAT_DT,
  XSD_DOUBLE_DT,
  XSD_HEX_BINARY_DT,
  XSD_BASE64_BINARY_DT,
  XSD_ANY_URI_DT,
  XSD_DATETIME_DT,
  XSD_DATETIME_STAMP_DT,
  ...XSD_INTEGER_BOUNDS.keys(),
]);


const XSD_FLOAT_MAX_VALUE = 3.4028234663852886e38;
const XSD_FLOAT_MIN_POSITIVE_VALUE = 1.401298464324817e-45;
const XSD_DOUBLE_MAX_VALUE = Number.MAX_VALUE;
const XSD_DOUBLE_MIN_POSITIVE_VALUE = Number.MIN_VALUE;

// Integer-derived datatypes from XML Schema Part 2 (and commonly used ones).
const XSD_INTEGER_DERIVED_DTS = new Set([
  XSD_INTEGER_DT,
  XSD_NS + 'nonPositiveInteger',
  XSD_NS + 'negativeInteger',
  XSD_NS + 'long',
  XSD_NS + 'int',
  XSD_NS + 'short',
  XSD_NS + 'byte',
  XSD_NS + 'nonNegativeInteger',
  XSD_NS + 'unsignedLong',
  XSD_NS + 'unsignedInt',
  XSD_NS + 'unsignedShort',
  XSD_NS + 'unsignedByte',
  XSD_NS + 'positiveInteger',
]);

function parseBooleanLiteralInfo(t) {
  if (!(t instanceof Literal)) return null;

  const boolDt = XSD_NS + 'boolean';
  const v = t.value;
  const [lex, dt] = literalParts(v);

  // Typed xsd:boolean: accept "true"/"false"/"1"/"0"
  if (dt !== null) {
    if (dt !== boolDt) return null;
    const s = stripQuotes(lex);
    if (s === 'true' || s === '1') return { dt: boolDt, value: true };
    if (s === 'false' || s === '0') return { dt: boolDt, value: false };
    return null;
  }

  // Untyped boolean token: true/false
  if (v === 'true') return { dt: boolDt, value: true };
  if (v === 'false') return { dt: boolDt, value: false };
  return null;
}

function parseXsdFloatSpecialLex(s) {
  if (s === 'INF' || s === '+INF') return Infinity;
  if (s === '-INF') return -Infinity;
  if (s === 'NaN') return NaN;
  return null;
}

function inferDatatypeForShorthandLexical(lex) {
  if (typeof lex !== 'string' || isQuotedLexical(lex)) return null;
  if (lex === 'true' || lex === 'false') return XSD_NS + 'boolean';
  if (/^[+-]?\d+$/.test(lex)) return XSD_NS + 'integer';
  if (/^[+-]?(?:\d+\.\d*|\.\d+)$/.test(lex)) return XSD_NS + 'decimal';
  if (/^[+-]?(?:\d+\.\d*|\.\d+|\d+)(?:[eE][+-]?\d+)$/.test(lex)) return XSD_NS + 'double';
  return null;
}


function extractLiteralLanguageTag(litVal) {
  if (typeof litVal !== 'string' || !literalHasLangTag(litVal)) return null;

  let lastQuote;
  let quoteLen;
  if (litVal.startsWith('\"\"\"')) {
    lastQuote = litVal.lastIndexOf('\"\"\"');
    quoteLen = 3;
  } else {
    lastQuote = litVal.lastIndexOf('"');
    quoteLen = 1;
  }

  if (lastQuote < 0) return null;
  const after = lastQuote + quoteLen;
  if (after >= litVal.length || litVal[after] !== '@') return null;
  const tag = litVal.slice(after + 1);
  if (!isValidLanguageTag(tag, true)) return null;
  return tag.toLowerCase();
}

function isValidLanguageTag(tag, allowDirectionalSuffix) {
  if (typeof tag !== 'string') return false;
  const pattern = allowDirectionalSuffix
    ? /^[A-Za-z]{1,8}(?:-[A-Za-z0-9]{1,8})*(?:--(?:ltr|rtl))?$/
    : /^[A-Za-z]{1,8}(?:-[A-Za-z0-9]{1,8})*$/;
  return pattern.test(tag);
}

function literalLexicalValue(litVal) {
  const [lex] = literalParts(litVal);
  if (isQuotedLexical(lex)) return decodeN3StringEscapes(stripQuotes(lex));
  return typeof lex === 'string' ? lex : String(lex);
}

function literalDatatypeIri(t) {
  if (!(t instanceof Literal)) return null;
  if (literalHasLangTag(t.value)) return RDF_LANGSTRING_DT;

  const [lex, dt] = literalParts(t.value);
  if (dt !== null) return dt;
  if (isPlainStringLiteralValue(t.value)) return XSD_STRING_DT;

  return inferDatatypeForShorthandLexical(lex) || XSD_STRING_DT;
}

function isSupportedDatatypeIri(dt) {
  return XSD_DATATYPE_BUILTIN_DTS.has(dt);
}

function makeDatatypeTypedLiteral(lexical, dt) {
  return internLiteral(`${JSON.stringify(String(lexical))}^^<${dt}>`);
}

function makeLangStringLiteral(lexical, lang) {
  return internLiteral(`${JSON.stringify(String(lexical))}@${String(lang).toLowerCase()}`);
}

function canonicalIntegerLex(v) {
  return v === 0n ? '0' : v.toString();
}

function canonicalDecimalLexFromParts(num, scale) {
  if (num === 0n) return '0.0';
  const neg = num < 0n;
  let digits = (neg ? -num : num).toString();
  if (scale > 0) {
    while (digits.length <= scale) digits = `0${digits}`;
  }
  let intPart = scale > 0 ? digits.slice(0, digits.length - scale) : digits;
  let fracPart = scale > 0 ? digits.slice(digits.length - scale) : '';
  intPart = intPart.replace(/^0+(?=\d)/, '') || '0';
  fracPart = fracPart.replace(/0+$/g, '');
  if (!fracPart) fracPart = '0';
  return `${neg ? '-' : ''}${intPart}.${fracPart}`;
}

function canonicalFloatDoubleLex(n) {
  const special = formatXsdFloatSpecialLex(n);
  if (special !== null) return special;
  if (Object.is(n, -0)) return '0';
  return String(n).replace('e', 'E');
}

function parseStringLikeDatatypeValue(lexical, dt) {
  const value = String(lexical);

  if (dt === XSD_NS + 'normalizedString') {
    if (/[\t\n\r]/.test(value)) return null;
  } else if (dt !== XSD_STRING_DT) {
    // String-derived datatypes with whitespace facet collapse are considered
    // lexically valid only when the spelling is already in collapsed form.
    if (/[\t\n\r]/.test(value) || /^ | $/.test(value) || / {2,}/.test(value)) return null;
  }

  if (dt === XSD_NS + 'language') {
    if (!isValidLanguageTag(value, false)) return null;
  } else if (dt === XSD_NS + 'Name') {
    if (!/^[:_\p{L}][:_\p{L}\p{N}.\-\u00B7\u0300-\u036F\u203F-\u2040]*$/u.test(value)) return null;
  } else if (dt === XSD_NS + 'NCName') {
    if (!/^[_\p{L}][_\p{L}\p{N}.\-\u00B7\u0300-\u036F\u203F-\u2040]*$/u.test(value)) return null;
  } else if (dt === XSD_NS + 'NMTOKEN') {
    if (!/^[:_\p{L}\p{N}.\-\u00B7\u0300-\u036F\u203F-\u2040]+$/u.test(value)) return null;
  }

  return {
    family: 'string',
    dt,
    value: dt === XSD_NS + 'language' ? value.toLowerCase() : value,
    canonicalLex: dt === XSD_NS + 'language' ? value.toLowerCase() : value,
    canonicalLiteral: makeDatatypeTypedLiteral(dt === XSD_NS + 'language' ? value.toLowerCase() : value, dt),
    comparable: true,
  };
}

function parsePlainLiteralDatatypeValue(lexical) {
  const parsed = splitPlainLiteralLexical(lexical);
  if (!parsed) return null;
  const canonicalLex = `${parsed.text}@${parsed.lang}`;
  return {
    family: 'plainLiteral',
    dt: RDF_PLAIN_LITERAL_DT,
    value: parsed.text,
    lang: parsed.lang,
    canonicalLex,
    canonicalLiteral: makeDatatypeTypedLiteral(canonicalLex, RDF_PLAIN_LITERAL_DT),
    comparable: true,
  };
}

function splitPlainLiteralLexical(lexical) {
  const s = String(lexical);
  const at = s.lastIndexOf('@');
  // rdf:PlainLiteral lexical forms encode the literal as text + "@" +
  // language-tag.  The language tag may be empty, e.g. "abc@".
  // A lexical with no separator at all, e.g. "abc", is ill-typed.
  if (at < 0) return null;
  const text = s.slice(0, at);
  const lang = s.slice(at + 1);
  if (lang !== '' && !isValidLanguageTag(lang, false)) return null;
  return { text, lang: lang.toLowerCase() };
}

function parseXmlLiteralDatatypeValue(lexical) {
  const s = String(lexical);
  if (!isWellFormedXmlFragment(s)) return null;
  const canonicalLex = s.trim();
  return {
    family: 'xmlLiteral',
    dt: RDF_XML_LITERAL_DT,
    value: canonicalLex,
    canonicalLex,
    canonicalLiteral: makeDatatypeTypedLiteral(canonicalLex, RDF_XML_LITERAL_DT),
    comparable: true,
  };
}

function parseBooleanDatatypeValue(lexical) {
  const s = String(lexical);
  if (s === 'true' || s === '1') {
    return {
      family: 'boolean',
      dt: XSD_BOOLEAN_DT,
      value: true,
      canonicalLex: 'true',
      canonicalLiteral: makeDatatypeTypedLiteral('true', XSD_BOOLEAN_DT),
      comparable: true,
    };
  }
  if (s === 'false' || s === '0') {
    return {
      family: 'boolean',
      dt: XSD_BOOLEAN_DT,
      value: false,
      canonicalLex: 'false',
      canonicalLiteral: makeDatatypeTypedLiteral('false', XSD_BOOLEAN_DT),
      comparable: true,
    };
  }
  return null;
}

function parseIntegerDatatypeValue(lexical, dt) {
  const s = String(lexical);
  if (!/^[+-]?\d+$/.test(s)) return null;
  let value;
  try {
    value = BigInt(s);
  } catch (_) {
    return null;
  }

  const bounds = XSD_INTEGER_BOUNDS.get(dt);
  if (bounds) {
    const [min, max] = bounds;
    if (min !== null && value < min) return null;
    if (max !== null && value > max) return null;
  }

  const canonicalLex = canonicalIntegerLex(value);
  return {
    family: 'numeric',
    numericKind: 'decimalExact',
    dt,
    decimalNum: value,
    decimalScale: 0,
    value,
    canonicalLex,
    canonicalLiteral: makeDatatypeTypedLiteral(canonicalLex, dt),
    comparable: true,
  };
}

function parseDecimalDatatypeValue(lexical) {
  const parsed = parseXsdDecimalToBigIntScale(String(lexical), { trim: false });
  if (!parsed) return null;
  const canonicalLex = canonicalDecimalLexFromParts(parsed.num, parsed.scale);
  return {
    family: 'numeric',
    numericKind: 'decimalExact',
    dt: XSD_DECIMAL_DT,
    decimalNum: parsed.num,
    decimalScale: parsed.scale,
    canonicalLex,
    canonicalLiteral: makeDatatypeTypedLiteral(canonicalLex, XSD_DECIMAL_DT),
    comparable: true,
  };
}

function isXsdFloatDoubleLexical(s) {
  if (parseXsdFloatSpecialLex(s) !== null) return true;
  return /^[+-]?(?:(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|\d+(?:[eE][+-]?\d+))$/.test(s);
}

function parseFloatDoubleDatatypeValue(lexical, dt) {
  const s = String(lexical);
  if (!isXsdFloatDoubleLexical(s)) return null;
  const special = parseXsdFloatSpecialLex(s);
  const value = special !== null ? special : Number(s);
  if (Number.isNaN(value) && s !== 'NaN') return null;
  if (Number.isFinite(value)) {
    const abs = Math.abs(value);
    if (dt === XSD_FLOAT_DT && abs > 0 && (abs > XSD_FLOAT_MAX_VALUE || abs < XSD_FLOAT_MIN_POSITIVE_VALUE)) return null;
    if (dt === XSD_DOUBLE_DT && abs > 0 && (abs > XSD_DOUBLE_MAX_VALUE || abs < XSD_DOUBLE_MIN_POSITIVE_VALUE)) return null;
  }
  const canonicalLex = canonicalFloatDoubleLex(value);
  return {
    family: 'numeric',
    numericKind: 'floatDouble',
    dt,
    value,
    canonicalLex,
    canonicalLiteral: makeDatatypeTypedLiteral(canonicalLex, dt),
    comparable: !Number.isNaN(value),
  };
}

function normalizeBase64Lexical(s) {
  return String(s).replace(/[\t\n\r ]+/g, '');
}

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const BASE64_LOOKUP = (() => {
  const m = Object.create(null);
  for (let i = 0; i < BASE64_ALPHABET.length; i++) m[BASE64_ALPHABET[i]] = i;
  return m;
})();

function decodeBase64Bytes(input) {
  const s = normalizeBase64Lexical(input);
  if (s.length === 0) return [];
  if (s.length % 4 !== 0) return null;
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(s)) return null;
  const pad = s.endsWith('==') ? 2 : s.endsWith('=') ? 1 : 0;
  if (pad && s.slice(0, -pad).includes('=')) return null;

  const out = [];
  for (let i = 0; i < s.length; i += 4) {
    const c0 = BASE64_LOOKUP[s[i]];
    const c1 = BASE64_LOOKUP[s[i + 1]];
    const c2 = s[i + 2] === '=' ? 0 : BASE64_LOOKUP[s[i + 2]];
    const c3 = s[i + 3] === '=' ? 0 : BASE64_LOOKUP[s[i + 3]];
    if (c0 == null || c1 == null || c2 == null || c3 == null) return null;
    const n = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    out.push((n >> 16) & 0xff);
    if (s[i + 2] !== '=') out.push((n >> 8) & 0xff);
    if (s[i + 3] !== '=') out.push(n & 0xff);
    if ((s[i + 2] === '=' || s[i + 3] === '=') && i + 4 !== s.length) return null;
  }
  return out;
}

function encodeBase64Bytes(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    const n = (b0 << 16) | (b1 << 8) | b2;
    out += BASE64_ALPHABET[(n >> 18) & 63];
    out += BASE64_ALPHABET[(n >> 12) & 63];
    out += i + 1 < bytes.length ? BASE64_ALPHABET[(n >> 6) & 63] : '=';
    out += i + 2 < bytes.length ? BASE64_ALPHABET[n & 63] : '=';
  }
  return out;
}

function parseBinaryDatatypeValue(lexical, dt) {
  const s = String(lexical);
  let bytes;
  let canonicalLex;
  if (dt === XSD_HEX_BINARY_DT) {
    if (!/^(?:[0-9A-Fa-f]{2})*$/.test(s)) return null;
    bytes = [];
    for (let i = 0; i < s.length; i += 2) bytes.push(parseInt(s.slice(i, i + 2), 16));
    canonicalLex = s.toUpperCase();
  } else {
    bytes = decodeBase64Bytes(s);
    if (bytes === null) return null;
    canonicalLex = encodeBase64Bytes(bytes);
  }

  return {
    family: 'binary',
    dt,
    bytes,
    canonicalLex,
    canonicalLiteral: makeDatatypeTypedLiteral(canonicalLex, dt),
    comparable: true,
  };
}

function parseAnyUriDatatypeValue(lexical) {
  const value = String(lexical);
  if (/[^\u0021-\u007E]/.test(value) || /[<>"{}|\\^`]/.test(value)) return null;
  for (let i = 0; i < value.length; i += 1) {
    if (value[i] === '%' && !/^[0-9A-Fa-f]{2}$/.test(value.slice(i + 1, i + 3))) return null;
  }
  if (!isValidIriReferenceLexical(value)) return null;
  return {
    family: 'anyURI',
    dt: XSD_ANY_URI_DT,
    value,
    canonicalLex: value,
    canonicalLiteral: makeDatatypeTypedLiteral(value, XSD_ANY_URI_DT),
    comparable: true,
  };
}

function isValidIriReferenceLexical(value) {
  // Minimal RFC 3987/3986 structural check for IRI references.  In
  // particular, a relative reference may not start with a colon-bearing first
  // path segment such as ":abc"; this is the OWL 2 RL anyURI illtyped case.
  // Empty references and fragment-only references are allowed.
  const s = String(value);
  if (s === '') return true;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(s)) return true; // absolute scheme
  if (s.startsWith('//') || s.startsWith('/') || s.startsWith('?') || s.startsWith('#')) return true;
  const cut = s.search(/[/?#]/);
  const firstSegment = cut < 0 ? s : s.slice(0, cut);
  return !firstSegment.includes(':');
}

function isWellFormedXmlFragment(input) {
  const source = String(input).trim();
  if (!source) return false;
  const stack = [];
  let seenElement = false;
  let position = 0;

  while (position < source.length) {
    const open = source.indexOf('<', position);
    if (open < 0) return stack.length === 0 && isValidXmlText(source.slice(position)) && seenElement;
    if (!isValidXmlText(source.slice(position, open))) return false;

    if (source.startsWith('<!--', open)) {
      const close = source.indexOf('-->', open + 4);
      if (close < 0 || source.slice(open + 4, close).includes('--')) return false;
      position = close + 3;
      continue;
    }

    if (source.startsWith('<![CDATA[', open)) {
      const close = source.indexOf(']]>', open + 9);
      if (close < 0) return false;
      position = close + 3;
      continue;
    }

    if (source.startsWith('<?', open)) {
      const close = source.indexOf('?>', open + 2);
      if (close < 0) return false;
      position = close + 2;
      continue;
    }

    if (source.startsWith('</', open)) {
      const close = source.indexOf('>', open + 2);
      if (close < 0) return false;
      const name = source.slice(open + 2, close).trim();
      if (!isValidXmlName(name) || stack.pop() !== name) return false;
      position = close + 1;
      continue;
    }

    const close = findXmlTagEnd(source, open + 1);
    if (close < 0) return false;
    const raw = source.slice(open + 1, close);
    const selfClosing = /\/\s*$/.test(raw);
    const content = selfClosing ? raw.replace(/\/\s*$/, '').trim() : raw.trim();
    const nameMatch = /^([^\s/>]+)/.exec(content);
    if (!nameMatch || !isValidXmlName(nameMatch[1]) || !areValidXmlAttributes(content.slice(nameMatch[0].length))) return false;
    seenElement = true;
    if (!selfClosing) stack.push(nameMatch[1]);
    position = close + 1;
  }

  return stack.length === 0 && seenElement;
}

function findXmlTagEnd(source, start) {
  let quote = null;
  for (let i = start; i < source.length; i += 1) {
    const ch = source[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i;
    }
  }
  return -1;
}

function areValidXmlAttributes(source) {
  let rest = String(source).trim();
  const seen = new Set();
  while (rest) {
    const m = /^([A-Za-z_:\u0080-\uFFFF][A-Za-z0-9_.:\-\u0080-\uFFFF]*)\s*=\s*("[^"]*"|'[^']*')\s*/u.exec(rest);
    if (!m || seen.has(m[1]) || !isValidXmlAttributeValue(m[2].slice(1, -1))) return false;
    seen.add(m[1]);
    rest = rest.slice(m[0].length).trim();
  }
  return true;
}

function isValidXmlAttributeValue(value) {
  return !/[<]/.test(value) && isValidXmlText(value);
}

function isValidXmlText(value) {
  return !/[<&]/.test(String(value).replace(/&(?:amp|lt|gt|quot|apos|#\d+|#x[0-9A-Fa-f]+);/g, ''));
}

function isValidXmlName(name) {
  return /^[A-Za-z_:\u0080-\uFFFF][A-Za-z0-9_.:\-\u0080-\uFFFF]*$/u.test(name) && !/^xml$/i.test(name);
}

function isLeapYearBigInt(year) {
  if (year % 400n === 0n) return true;
  if (year % 100n === 0n) return false;
  return year % 4n === 0n;
}

function daysInMonthBigInt(year, month) {
  if (month === 2) return isLeapYearBigInt(year) ? 29 : 28;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

function floorDivBigInt(a, b) {
  let q = a / b;
  const r = a % b;
  if (r !== 0n && ((r > 0n) !== (b > 0n))) q -= 1n;
  return q;
}

function daysFromCivilBigInt(year, month, day) {
  let y = year;
  if (month <= 2) y -= 1n;
  const era = floorDivBigInt(y, 400n);
  const yoe = y - era * 400n;
  const mp = BigInt(month + (month > 2 ? -3 : 9));
  const doy = (153n * mp + 2n) / 5n + BigInt(day) - 1n;
  const doe = yoe * 365n + yoe / 4n - yoe / 100n + doy;
  return era * 146097n + doe - 719468n;
}

function civilFromDaysBigInt(days) {
  const z = days + 719468n;
  const era = floorDivBigInt(z, 146097n);
  const doe = z - era * 146097n;
  const yoe = (doe - doe / 1460n + doe / 36524n - doe / 146096n) / 365n;
  let year = yoe + era * 400n;
  const doy = doe - (365n * yoe + yoe / 4n - yoe / 100n);
  const mp = (5n * doy + 2n) / 153n;
  const day = doy - (153n * mp + 2n) / 5n + 1n;
  const month = mp < 10n ? mp + 3n : mp - 9n;
  if (month <= 2n) year += 1n;
  return { year, month: Number(month), day: Number(day) };
}

function isValidXsdYearLex(s) {
  const body = s.startsWith('-') ? s.slice(1) : s;
  if (!/^\d{4,}$/.test(body)) return false;
  return body.length === 4 || body[0] !== '0';
}

function canonicalYearLex(year) {
  if (year < 0n) return `-${(-year).toString().padStart(4, '0')}`;
  return year.toString().padStart(4, '0');
}

function formatDateTimeLocalKey(year, month, day, hour, minute, second, frac) {
  return `${canonicalYearLex(year)}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:${String(second).padStart(2, '0')}${frac ? `.${frac}` : ''}`;
}

function parseDateTimeDatatypeValue(lexical, dt) {
  const s = String(lexical);
  const m = /^(-?\d{4,})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})?$/.exec(s);
  if (!m || !isValidXsdYearLex(m[1])) return null;

  const year = BigInt(m[1]);
  let month = Number(m[2]);
  let day = Number(m[3]);
  let hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  let frac = m[7] || '';
  const tz = m[8] || null;
  if (dt === XSD_DATETIME_STAMP_DT && !tz) return null;
  if (!(month >= 1 && month <= 12)) return null;
  if (!(day >= 1 && day <= daysInMonthBigInt(year, month))) return null;
  if (!(minute >= 0 && minute <= 59)) return null;
  if (!(second >= 0 && second <= 59)) return null;

  let dayCount = daysFromCivilBigInt(year, month, day);
  let normalizedYear = year;
  if (hour === 24) {
    if (minute !== 0 || second !== 0 || /[1-9]/.test(frac)) return null;
    hour = 0;
    dayCount += 1n;
    const civil = civilFromDaysBigInt(dayCount);
    normalizedYear = civil.year;
    month = civil.month;
    day = civil.day;
  } else if (!(hour >= 0 && hour <= 23)) {
    return null;
  }

  frac = frac.replace(/0+$/g, '');
  const fracScale = frac.length;
  const fracNum = frac ? BigInt(frac) : 0n;

  let offsetMinutes = null;
  if (tz) {
    if (tz === 'Z') {
      offsetMinutes = 0;
    } else {
      const sign = tz[0] === '-' ? -1 : 1;
      const hh = Number(tz.slice(1, 3));
      const mm = Number(tz.slice(4, 6));
      if (!(hh >= 0 && hh <= 14) || !(mm >= 0 && mm <= 59)) return null;
      if (hh === 14 && mm !== 0) return null;
      offsetMinutes = sign * (hh * 60 + mm);
    }
  }

  let totalSeconds = dayCount * 86400n + BigInt(hour * 3600 + minute * 60 + second);
  if (offsetMinutes !== null) totalSeconds -= BigInt(offsetMinutes * 60);

  const localKey = formatDateTimeLocalKey(normalizedYear, month, day, hour, minute, second, frac);
  const canonicalLex = canonicalDateTimeLex(totalSeconds, fracNum, fracScale, offsetMinutes !== null, localKey);
  return {
    family: 'dateTime',
    dt,
    hasTimezone: offsetMinutes !== null,
    totalSeconds,
    fracNum,
    fracScale,
    localKey,
    canonicalLex,
    canonicalLiteral: makeDatatypeTypedLiteral(canonicalLex, dt),
    comparable: true,
  };
}

function canonicalDateTimeLex(totalSeconds, fracNum, fracScale, hasTimezone, localKey) {
  const frac = fracScale > 0 ? `.${fracNum.toString().padStart(fracScale, '0')}` : '';
  if (!hasTimezone) return localKey;

  const secondsPerDay = 86400n;
  const dayCount = floorDivBigInt(totalSeconds, secondsPerDay);
  const secondOfDay = totalSeconds - dayCount * secondsPerDay;
  const civil = civilFromDaysBigInt(dayCount);
  const hour = Number(secondOfDay / 3600n);
  const minute = Number((secondOfDay % 3600n) / 60n);
  const second = Number(secondOfDay % 60n);
  return formatDateTimeLocalKey(civil.year, civil.month, civil.day, hour, minute, second, frac) + 'Z';
}

function parseLangStringDatatypeValue(t, lexical) {
  const tag = extractLiteralLanguageTag(t.value);
  if (tag === null) return null;
  return {
    family: 'langString',
    dt: RDF_LANGSTRING_DT,
    value: String(lexical),
    lang: tag.toLowerCase(),
    canonicalLex: String(lexical),
    canonicalLiteral: makeLangStringLiteral(lexical, tag),
    comparable: true,
  };
}

function literalTermDatatypeKey(t) {
  return `${literalLexicalValue(t.value)}^^${literalDatatypeIri(t) || ''}`;
}

function parseDatatypeValueForDatatype(t, dt) {
  if (!(t instanceof Literal) || typeof dt !== 'string' || !isSupportedDatatypeIri(dt)) return null;

  if (dt === RDFS_LITERAL_DT) {
    const ownDt = literalDatatypeIri(t);
    if (ownDt === null || !isSupportedDatatypeIri(ownDt)) return null;
    const ownValue = parseDatatypeValueForDatatype(t, ownDt);
    if (!ownValue) return null;
    return {
      family: 'literal',
      dt: RDFS_LITERAL_DT,
      value: literalTermDatatypeKey(t),
      canonicalLex: literalLexicalValue(t.value),
      canonicalLiteral: t,
      comparable: false,
    };
  }

  const lexical = literalLexicalValue(t.value);

  if (dt === RDF_LANGSTRING_DT) return parseLangStringDatatypeValue(t, lexical);
  if (dt === RDF_PLAIN_LITERAL_DT) return parsePlainLiteralDatatypeValue(lexical);
  if (dt === RDF_XML_LITERAL_DT) return parseXmlLiteralDatatypeValue(lexical);
  if (literalHasLangTag(t.value)) return null;
  if (XSD_STRING_LIKE_DTS.has(dt)) return parseStringLikeDatatypeValue(lexical, dt);
  if (dt === XSD_BOOLEAN_DT) return parseBooleanDatatypeValue(lexical);
  if (dt === XSD_INTEGER_DT || XSD_INTEGER_BOUNDS.has(dt)) return parseIntegerDatatypeValue(lexical, dt);
  if (dt === XSD_DECIMAL_DT) return parseDecimalDatatypeValue(lexical);
  if (dt === XSD_FLOAT_DT || dt === XSD_DOUBLE_DT) return parseFloatDoubleDatatypeValue(lexical, dt);
  if (dt === XSD_HEX_BINARY_DT || dt === XSD_BASE64_BINARY_DT) return parseBinaryDatatypeValue(lexical, dt);
  if (dt === XSD_ANY_URI_DT) return parseAnyUriDatatypeValue(lexical);
  if (dt === XSD_DATETIME_DT || dt === XSD_DATETIME_STAMP_DT) return parseDateTimeDatatypeValue(lexical, dt);

  return null;
}

function parseDatatypeValue(t) {
  const dt = literalDatatypeIri(t);
  return dt === null ? null : parseDatatypeValueForDatatype(t, dt);
}

function compareDecimalExactValues(a, b) {
  const scale = Math.max(a.decimalScale, b.decimalScale);
  return a.decimalNum * pow10n(scale - a.decimalScale) === b.decimalNum * pow10n(scale - b.decimalScale);
}

function datatypeValuesSame(a, b) {
  if (!a || !b || !a.comparable || !b.comparable) return false;
  if (a.family === 'langString' || b.family === 'langString' || a.family === 'plainLiteral' || b.family === 'plainLiteral') {
    return a.family === b.family && a.value === b.value && a.lang === b.lang;
  }
  if (a.family === 'string' && b.family === 'string') return a.value === b.value;
  if (a.family === 'xmlLiteral' && b.family === 'xmlLiteral') return a.value === b.value;
  if (a.family === 'boolean' && b.family === 'boolean') return a.value === b.value;
  if (a.family === 'anyURI' && b.family === 'anyURI') return a.value === b.value;
  if (a.family === 'binary' && b.family === 'binary') {
    if (a.bytes.length !== b.bytes.length) return false;
    for (let i = 0; i < a.bytes.length; i++) if (a.bytes[i] !== b.bytes[i]) return false;
    return true;
  }
  if (a.family === 'numeric' && b.family === 'numeric') {
    if (a.numericKind === 'decimalExact' && b.numericKind === 'decimalExact') return compareDecimalExactValues(a, b);
    const av = a.numericKind === 'decimalExact' ? Number(a.decimalNum) / 10 ** a.decimalScale : a.value;
    const bv = b.numericKind === 'decimalExact' ? Number(b.decimalNum) / 10 ** b.decimalScale : b.value;
    return !Number.isNaN(av) && !Number.isNaN(bv) && av === bv;
  }
  if (a.family === 'dateTime' && b.family === 'dateTime') {
    if (a.hasTimezone !== b.hasTimezone) return false;
    if (!a.hasTimezone) return a.localKey === b.localKey;
    if (a.totalSeconds !== b.totalSeconds) return false;
    const scale = Math.max(a.fracScale, b.fracScale);
    return a.fracNum * pow10n(scale - a.fracScale) === b.fracNum * pow10n(scale - b.fracScale);
  }
  return false;
}

function datatypeValuesComparable(a, b) {
  if (!a || !b || !a.comparable || !b.comparable) return false;
  if (a.family === 'dateTime' && b.family === 'dateTime' && a.hasTimezone !== b.hasTimezone) return false;
  if (a.family === 'numeric' && b.family === 'numeric') return true;
  if (a.family === 'langString' || b.family === 'langString') return a.family === b.family;
  if (a.family === 'plainLiteral' || b.family === 'plainLiteral') return a.family === b.family;
  if (a.family === 'string' || b.family === 'string') return a.family === b.family;
  return a.family === b.family;
}

function evalBindBuiltinObject(outTerm, valueTerm, subst) {
  if (outTerm instanceof Var) {
    const s2 = __cloneSubst(subst);
    s2[outTerm.name] = valueTerm;
    return [s2];
  }
  if (outTerm instanceof Blank) return [__cloneSubst(subst)];
  const s2 = unifyTerm(outTerm, valueTerm, subst);
  return s2 !== null ? [s2] : [];
}

function evalDatatypeInspectionBuiltin(g, subst, kind) {
  if (!(g.s instanceof Literal)) return [];

  let valueTerm;
  if (kind === 'datatype') {
    const dt = literalDatatypeIri(g.s);
    if (dt === null) return [];
    valueTerm = internIri(dt);
    return evalBindBuiltinObject(g.o, valueTerm, subst);
  } else if (kind === 'lexicalForm') {
    valueTerm = makeStringLiteral(literalLexicalValue(g.s.value));
  } else if (kind === 'language') {
    const tag = extractLiteralLanguageTag(g.s.value);
    if (tag === null) return [];
    valueTerm = makeStringLiteral(tag);
  } else if (kind === 'canonicalLiteral') {
    const info = parseDatatypeValue(g.s);
    if (!info) return [];
    valueTerm = info.canonicalLiteral;
  } else {
    return [];
  }

  return evalBindBuiltinObject(g.o, valueTerm, subst);
}

function booleanTermValue(t) {
  const info = parseBooleanLiteralInfo(t);
  return info ? info.value : null;
}

function makeBooleanLiteral(value) {
  return internLiteral(value ? 'true' : 'false');
}

function evalDatatypeValidityBooleanResult(outTerm, result, subst) {
  if (outTerm instanceof Var || outTerm instanceof Blank) return evalBindBuiltinObject(outTerm, makeBooleanLiteral(result), subst);
  const expected = booleanTermValue(outTerm);
  return expected === result ? [__cloneSubst(subst)] : [];
}

function evalDatatypeValidityBuiltin(g, subst, positive) {
  if (g.s instanceof ListTerm && g.s.elems.length === 2) {
    const [lit, dtTerm] = g.s.elems;
    if (!(lit instanceof Literal) || !(dtTerm instanceof Iri)) return [];
    const dt = dtTerm.value;
    if (!isSupportedDatatypeIri(dt)) return [];
    const ok = parseDatatypeValueForDatatype(lit, dt) !== null;
    return evalDatatypeValidityBooleanResult(g.o, positive ? ok : !ok, subst);
  }

  if (!(g.s instanceof Literal)) return [];

  let dt = null;
  if (g.o instanceof Iri) dt = g.o.value;
  else if (g.o instanceof Var) dt = literalDatatypeIri(g.s);
  else return [];

  if (dt === null || !isSupportedDatatypeIri(dt)) return [];
  const ok = parseDatatypeValueForDatatype(g.s, dt) !== null;
  if (positive && !ok) return [];
  if (!positive && ok) return [];

  if (g.o instanceof Var) return evalBindBuiltinObject(g.o, internIri(dt), subst);
  return [__cloneSubst(subst)];
}

function evalDatatypeValueComparisonBuiltin(g, subst, same) {
  if (!(g.s instanceof Literal) || !(g.o instanceof Literal)) return [];
  const a = parseDatatypeValue(g.s);
  const b = parseDatatypeValue(g.o);
  if (!datatypeValuesComparable(a, b)) return [];
  const eq = datatypeValuesSame(a, b);
  if (same ? eq : !eq) return [__cloneSubst(subst)];
  return [];
}

function evalOwlSameAsBuiltin(g, subst, facts, maxResults) {
  const out = [];
  const seen = new Set();
  const limit = typeof maxResults === 'number' && maxResults > 0 ? maxResults : Infinity;

  function addPair(left, right) {
    if (out.length >= limit) return true;
    const key = `${termFastKey ? termFastKey(left) : termToN3(left)} ${termFastKey ? termFastKey(right) : termToN3(right)}`;
    if (seen.has(key)) return false;
    let s2 = unifyTerm(g.s, left, subst);
    if (s2 === null) return false;
    s2 = unifyTerm(g.o, right, s2);
    if (s2 === null) return false;
    seen.add(key);
    out.push(s2);
    return out.length >= limit;
  }

  function addReflexive(term) {
    return addPair(term, term);
  }

  const sameAsIri = OWL_NS + 'sameAs';
  const differentFromIri = OWL_NS + 'differentFrom';

  for (const tr of facts || []) {
    if (tr && tr.p instanceof Iri && tr.p.value === sameAsIri) {
      if (addPair(tr.s, tr.o)) return out;
    }
  }

  // owl:sameAs is reflexive.  Avoid enumerating the entire active term universe
  // for fully-unbound goals; only add the reflexive pairs that are immediately
  // needed to detect explicit self-diversity (?x owl:differentFrom ?x).
  if (!(g.s instanceof Var) && !(g.o instanceof Var)) {
    if (termsEqual(g.s, g.o)) addReflexive(g.s);
  } else if (!(g.s instanceof Var)) {
    addReflexive(g.s);
  } else if (!(g.o instanceof Var)) {
    addReflexive(g.o);
  } else {
    for (const tr of facts || []) {
      if (tr && tr.p instanceof Iri && tr.p.value === differentFromIri && termsEqual(tr.s, tr.o)) {
        if (addReflexive(tr.s)) return out;
      }
    }
  }

  return out;
}

// ===========================================================================
// Math builtin helpers
// ===========================================================================

function formatXsdFloatSpecialLex(n) {
  if (n === Infinity) return 'INF';
  if (n === -Infinity) return '-INF';
  if (Number.isNaN(n)) return 'NaN';
  return null;
}

function isQuotedLexical(lex) {
  // Accept both Turtle/N3 quoting styles:
  //   short:  "..."  or  '...'
  //   long:   """..."""  or  '''...'''
  if (typeof lex !== 'string') return false;
  const n = lex.length;
  if (n >= 6 && ((lex.startsWith('"""') && lex.endsWith('"""')) || (lex.startsWith("'''") && lex.endsWith("'''"))))
    return true;
  if (n >= 2) {
    const a = lex[0];
    const b = lex[n - 1];
    return (a === '"' && b === '"') || (a === "'" && b === "'");
  }
  return false;
}

function isXsdNumericDatatype(dt) {
  if (dt === null) return false;
  return dt === XSD_DECIMAL_DT || dt === XSD_DOUBLE_DT || dt === XSD_FLOAT_DT || XSD_INTEGER_DERIVED_DTS.has(dt);
}

function isXsdIntegerDatatype(dt) {
  if (dt === null) return false;
  return XSD_INTEGER_DERIVED_DTS.has(dt);
}

function looksLikeUntypedNumericTokenLex(lex) {
  // We only treat *unquoted* tokens as "untyped numeric" (Turtle/N3 numeric literal).
  // Quoted literals without datatype are strings, never numbers.
  if (isQuotedLexical(lex)) return false;

  // integer
  if (/^[+-]?\d+$/.test(lex)) return true;

  // decimal (no exponent)
  if (/^[+-]?(?:\d+\.\d*|\.\d+)$/.test(lex)) return true;

  // double (with exponent)
  if (/^[+-]?(?:\d+\.\d*|\.\d+|\d+)(?:[eE][+-]?\d+)$/.test(lex)) return true;

  return false;
}

function parseNum(t) {
  // Parse as JS Number, but ONLY for xsd numeric datatypes or untyped numeric tokens.
  // For xsd:float/xsd:double, accept INF/-INF/NaN (and +INF).
  if (!(t instanceof Literal)) return null;

  const key = t.value;
  const useCache = __useNumericCacheKey(key);
  if (useCache && __parseNumCache.has(key)) return __parseNumCache.get(key);

  const [lex, dt] = literalParts(key);

  // Typed literals: must be xsd numeric.
  if (dt !== null) {
    if (!isXsdNumericDatatype(dt)) {
      if (useCache) __parseNumCache.set(key, null);
      return null;
    }
    const val = stripQuotes(lex);

    // float/double: allow INF/-INF/NaN and allow +/-Infinity results
    if (dt === XSD_FLOAT_DT || dt === XSD_DOUBLE_DT) {
      const sp = parseXsdFloatSpecialLex(val);
      if (sp !== null) {
        if (useCache) __parseNumCache.set(key, sp);
        return sp;
      }
      const n = Number(val);
      if (Number.isNaN(n)) {
        if (useCache) __parseNumCache.set(key, null);
        return null;
      }
      if (useCache) __parseNumCache.set(key, n);
      return n; // may be finite, +/-Infinity
    }

    // decimal/integer-derived: keep strict finite parsing
    const n = Number(val);
    if (!Number.isFinite(n)) {
      if (useCache) __parseNumCache.set(key, null);
      return null;
    }
    if (useCache) __parseNumCache.set(key, n);
    return n;
  }

  // Untyped literals: accept only unquoted numeric tokens.
  if (!looksLikeUntypedNumericTokenLex(lex)) {
    if (useCache) __parseNumCache.set(key, null);
    return null;
  }
  const n = Number(lex);
  if (!Number.isFinite(n)) {
    if (useCache) __parseNumCache.set(key, null);
    return null;
  }
  if (useCache) __parseNumCache.set(key, n);
  return n;
}

function parseIntLiteral(t) {
  // Parse as BigInt if (and only if) it is an integer literal in an integer datatype,
  // or an untyped integer token.
  if (!(t instanceof Literal)) return null;

  const key = t.value;
  const useCache = __useNumericCacheKey(key);
  if (useCache && __parseIntCache.has(key)) return __parseIntCache.get(key);

  const [lex, dt] = literalParts(key);

  if (dt !== null) {
    if (!isXsdIntegerDatatype(dt)) {
      if (useCache) __parseIntCache.set(key, null);
      return null;
    }
    const val = stripQuotes(lex);
    if (!/^[+-]?\d+$/.test(val)) {
      if (useCache) __parseIntCache.set(key, null);
      return null;
    }
    try {
      const out = BigInt(val);
      if (useCache) __parseIntCache.set(key, out);
      return out;
    } catch {
      if (useCache) __parseIntCache.set(key, null);
      return null;
    }
  }

  // Untyped: only accept unquoted integer tokens.
  if (isQuotedLexical(lex)) {
    if (useCache) __parseIntCache.set(key, null);
    return null;
  }
  if (!/^[+-]?\d+$/.test(lex)) {
    if (useCache) __parseIntCache.set(key, null);
    return null;
  }
  try {
    const out = BigInt(lex);
    if (useCache) __parseIntCache.set(key, out);
    return out;
  } catch {
    if (useCache) __parseIntCache.set(key, null);
    return null;
  }
}

function formatNum(n) {
  return String(n);
}

function parseXsdDecimalToBigIntScale(s, options = null) {
  let t = String(s);
  if (!options || options.trim !== false) t = t.trim();
  let sign = 1n;

  if (t.startsWith('+')) t = t.slice(1);
  else if (t.startsWith('-')) {
    sign = -1n;
    t = t.slice(1);
  }

  // xsd:decimal lexical: (\d+(\.\d*)?|\.\d+)
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(t)) return null;

  let intPart = '0';
  let fracPart = '';

  if (t.includes('.')) {
    const parts = t.split('.');
    intPart = parts[0] === '' ? '0' : parts[0];
    fracPart = parts[1] || '';
  } else {
    intPart = t;
  }

  // normalize
  intPart = intPart.replace(/^0+(?=\d)/, '');
  fracPart = fracPart.replace(/0+$/, ''); // drop trailing zeros

  const scale = fracPart.length;
  const digits = intPart + fracPart || '0';

  return { num: sign * BigInt(digits), scale };
}

function pow10n(k) {
  return 10n ** BigInt(k);
}

function absBigInt(x) {
  return x < 0n ? -x : x;
}

function bigintBitLength(x) {
  // Returns the bit length of |x| as a BigInt (0 for 0).
  const a = absBigInt(x);
  if (a === 0n) return 0n;
  // toString(2) is fine here: we only use this as a conservative size guard.
  return BigInt(a.toString(2).length);
}

function estimatePowResultBits(base, exp) {
  // Conservative estimate of bit length for |base| ** exp (exp >= 0).
  // For |base| in {0,1} this is tiny; otherwise ~ exp * log2(|base|).
  if (exp === 0n) return 1n;
  const a = absBigInt(base);
  if (a === 0n) return 1n; // 0**k (k>0) => 0
  if (a === 1n) return 1n;
  const bl = bigintBitLength(a);
  // If bl is the bit length, then 2^(bl-1) <= a < 2^bl.
  // So a^exp has < bl*exp bits and >= (bl-1)*exp+1 bits.
  return (bl - 1n) * exp + 1n;
}

// ===========================================================================
// Time & duration builtin helpers
// ===========================================================================

function parseXsdDateTerm(t) {
  if (!(t instanceof Literal)) return null;
  const [lex, dt] = literalParts(t.value);
  if (dt !== XSD_NS + 'date') return null;
  const val = stripQuotes(lex);
  const d = new Date(val + 'T00:00:00Z');
  if (Number.isNaN(d.getTime())) return null;
  return d;
}

function isXsdDateTimeDatatype(dt) {
  return dt === XSD_NS + 'dateTime' || dt === XSD_NS + 'dateTimeStamp';
}

function parseXsdDatetimeTerm(t) {
  if (!(t instanceof Literal)) return null;
  const [lex, dt] = literalParts(t.value);
  if (!isXsdDateTimeDatatype(dt)) return null;
  const val = stripQuotes(lex);

  // xsd:dateTimeStamp is a subtype of xsd:dateTime with a required timezone.
  // Keep xsd:dateTime's existing permissive behaviour, but reject stamp
  // lexicals that do not actually carry the required timezone.
  if (dt === XSD_NS + 'dateTimeStamp' && !/(Z|[+-]\d{2}:\d{2})$/.test(val)) return null;

  const d = new Date(val);
  if (Number.isNaN(d.getTime())) return null;
  return d; // Date in local/UTC, we only use timestamp
}

function parseXsdDateTimeLexParts(t) {
  // Parse *lexical* components of an xsd:dateTime/dateTimeStamp literal without timezone normalization.
  // Returns { yearStr, month, day, hour, minute, second, tz } or null.
  if (!(t instanceof Literal)) return null;
  const [lex, dt] = literalParts(t.value);
  if (!isXsdDateTimeDatatype(dt)) return null;
  const val = stripQuotes(lex);

  // xsd:dateTime lexical: YYYY-MM-DDThh:mm:ss(.s+)?(Z|(+|-)hh:mm)?
  // xsd:dateTimeStamp has the same lexical form, but with the timezone required.
  const m = /^(-?\d{4,})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-]\d{2}:\d{2})?$/.exec(val);
  if (!m) return null;

  const yearStr = m[1];
  const month = parseInt(m[2], 10);
  const day = parseInt(m[3], 10);
  const hour = parseInt(m[4], 10);
  const minute = parseInt(m[5], 10);
  const second = parseInt(m[6], 10);
  const tz = m[7] || null;
  if (dt === XSD_NS + 'dateTimeStamp' && !tz) return null;

  if (!(month >= 1 && month <= 12)) return null;
  if (!(day >= 1 && day <= 31)) return null;
  if (!(hour >= 0 && hour <= 23)) return null;
  if (!(minute >= 0 && minute <= 59)) return null;
  if (!(second >= 0 && second <= 59)) return null;

  return { yearStr, month, day, hour, minute, second, tz };
}

function parseDatetimeLike(t) {
  const d = parseXsdDateTerm(t);
  if (d !== null) return d;
  return parseXsdDatetimeTerm(t);
}

function parseIso8601DurationToSeconds(s) {
  if (!s) return null;
  if (s[0] !== 'P') return null;
  const it = s.slice(1);
  let num = '';
  let inTime = false;
  let years = 0,
    months = 0,
    weeks = 0,
    days = 0,
    hours = 0,
    minutes = 0,
    seconds = 0;

  for (const c of it) {
    if (c === 'T') {
      inTime = true;
      continue;
    }
    if (/[0-9.]/.test(c)) {
      num += c;
      continue;
    }
    if (!num) return null;
    const val = Number(num);
    if (Number.isNaN(val)) return null;
    num = '';
    if (!inTime && c === 'Y') years += val;
    else if (!inTime && c === 'M') months += val;
    else if (!inTime && c === 'W') weeks += val;
    else if (!inTime && c === 'D') days += val;
    else if (inTime && c === 'H') hours += val;
    else if (inTime && c === 'M') minutes += val;
    else if (inTime && c === 'S') seconds += val;
    else return null;
  }

  const totalDays =
    years * 365.2425 +
    months * 30.436875 +
    weeks * 7.0 +
    days +
    hours / 24.0 +
    minutes / (24.0 * 60.0) +
    seconds / (24.0 * 3600.0);

  return totalDays * 86400.0;
}

function parseNumericForCompareTerm(t) {
  // Strict: only accept xsd numeric literals, xsd:duration, xsd:date,
  // xsd:dateTime, and xsd:dateTimeStamp.
  // (or untyped numeric tokens).
  const bi = parseIntLiteral(t);
  if (bi !== null) return { kind: 'bigint', value: bi };

  const nDur = parseNumOrDuration(t);
  if (nDur !== null) return { kind: 'number', value: nDur };
  return null;
}

function cmpNumericInfo(aInfo, bInfo, op) {
  // op is one of ">", "<", ">=", "<=", "==", "!="
  if (!aInfo || !bInfo) return false;

  if (aInfo.kind === 'bigint' && bInfo.kind === 'bigint') {
    if (op === '>') return aInfo.value > bInfo.value;
    if (op === '<') return aInfo.value < bInfo.value;
    if (op === '>=') return aInfo.value >= bInfo.value;
    if (op === '<=') return aInfo.value <= bInfo.value;
    if (op === '==') return aInfo.value == bInfo.value;
    if (op === '!=') return aInfo.value != bInfo.value;
    return false;
  }

  const a = typeof aInfo.value === 'bigint' ? Number(aInfo.value) : aInfo.value;
  const b = typeof bInfo.value === 'bigint' ? Number(bInfo.value) : bInfo.value;

  if (op === '>') return a > b;
  if (op === '<') return a < b;
  if (op === '>=') return a >= b;
  if (op === '<=') return a <= b;
  if (op === '==') return a == b;
  if (op === '!=') return a != b;
  return false;
}

function evalNumericComparisonBuiltin(g, subst, op) {
  const aInfo = parseNumericForCompareTerm(g.s);
  const bInfo = parseNumericForCompareTerm(g.o);
  if (aInfo && bInfo && cmpNumericInfo(aInfo, bInfo, op)) return [__cloneSubst(subst)];

  if (g.s instanceof ListTerm && g.s.elems.length === 2) {
    const a2 = parseNumericForCompareTerm(g.s.elems[0]);
    const b2 = parseNumericForCompareTerm(g.s.elems[1]);
    if (a2 && b2 && cmpNumericInfo(a2, b2, op)) return [__cloneSubst(subst)];
  }
  return [];
}

function parseNumOrDuration(t) {
  const n = parseNum(t);
  if (n !== null) return n;

  // xsd:duration
  if (t instanceof Literal) {
    const [lex, dt] = literalParts(t.value);
    if (dt === XSD_NS + 'duration') {
      const val = stripQuotes(lex);
      const negative = val.startsWith('-');
      const core = negative ? val.slice(1) : val;
      if (!core.startsWith('P')) return null;
      const secs = parseIso8601DurationToSeconds(core);
      if (secs === null) return null;
      return negative ? -secs : secs;
    }
  }

  // xsd:date / xsd:dateTime / xsd:dateTimeStamp
  const dtval = parseDatetimeLike(t);
  if (dtval !== null) {
    return dtval.getTime() / 1000.0;
  }
  return null;
}

function formatDurationLiteralFromSeconds(secs) {
  // xsd:duration allows a leading '-' sign.
  // We emit a conservative seconds-only lexical form so we don't lose precision
  // for sub-day differences (e.g., PT900S).
  const neg = secs < 0;
  const abs = Math.abs(secs);
  const sLex = Number.isFinite(abs) ? (Number.isInteger(abs) && abs < 1e21 ? abs.toFixed(0) : String(abs)) : 'NaN';
  const core = `P${abs === 0 ? 'T0S' : `T${sLex}S`}`;
  const literalLex = neg ? `"-${core}"` : `"${core}"`;
  return internLiteral(`${literalLex}^^<${XSD_NS}duration>`);
}
function numEqualTerm(t, n, eps = 1e-9) {
  const v = parseNum(t);
  if (v === null) return false;

  // NaN is not equal to anything (including itself) for our numeric-equality use.
  if (Number.isNaN(v) || Number.isNaN(n)) return false;

  // Infinity handling
  if (!Number.isFinite(v) || !Number.isFinite(n)) return v === n;

  return Math.abs(v - n) < eps;
}

function numericTermsEqualWithinRoundoff(a, b) {
  const ai = parseNumericLiteralInfo(a);
  const bi = parseNumericLiteralInfo(b);
  if (!ai || !bi || ai.dt !== bi.dt) return false;
  if (ai.kind === 'bigint' || bi.kind === 'bigint') {
    return ai.kind === 'bigint' && bi.kind === 'bigint' && ai.value === bi.value;
  }

  const av = ai.value;
  const bv = bi.value;
  if (Number.isNaN(av) || Number.isNaN(bv)) return false;
  if (!Number.isFinite(av) || !Number.isFinite(bv)) return av === bv;
  const tolerance = 2 * Number.EPSILON * Math.max(1, Math.abs(av), Math.abs(bv));
  return Math.abs(av - bv) <= tolerance;
}

function numericDatatypeFromLex(lex) {
  if (/[eE]/.test(lex)) return XSD_DOUBLE_DT;
  if (lex.includes('.')) return XSD_DECIMAL_DT;
  return XSD_INTEGER_DT;
}

function parseNumericLiteralInfo(t) {
  if (!(t instanceof Literal)) return null;

  const key = t.value;
  const useCache = __useNumericCacheKey(key);
  if (useCache && __parseNumericInfoCache.has(key)) return __parseNumericInfoCache.get(key);

  const v = key;
  const [lex, dt] = literalParts(v);

  let dt2 = dt;
  let lexStr;

  if (dt2 !== null) {
    // Accept all xsd numeric datatypes; normalize integer-derived to xsd:integer.
    if (!isXsdNumericDatatype(dt2)) {
      if (useCache) __parseNumericInfoCache.set(key, null);
      return null;
    }
    if (isXsdIntegerDatatype(dt2)) dt2 = XSD_INTEGER_DT;
    lexStr = stripQuotes(lex);
  } else {
    // Untyped numeric token (N3/Turtle numeric literal)
    if (typeof v !== 'string') {
      if (useCache) __parseNumericInfoCache.set(key, null);
      return null;
    }
    if (v.startsWith('"')) {
      if (useCache) __parseNumericInfoCache.set(key, null);
      return null; // exclude quoted strings
    }
    if (!/^[+-]?(?:\d+\.\d*|\.\d+|\d+)(?:[eE][+-]?\d+)?$/.test(v)) {
      if (useCache) __parseNumericInfoCache.set(key, null);
      return null;
    }

    dt2 = numericDatatypeFromLex(v);
    lexStr = v;
  }

  if (dt2 === XSD_INTEGER_DT) {
    try {
      const info = { dt: dt2, kind: 'bigint', value: BigInt(lexStr), lexStr };
      if (useCache) __parseNumericInfoCache.set(key, info);
      return info;
    } catch {
      if (useCache) __parseNumericInfoCache.set(key, null);
      return null;
    }
  }

  // float/double special lexicals
  if (dt2 === XSD_FLOAT_DT || dt2 === XSD_DOUBLE_DT) {
    const sp = parseXsdFloatSpecialLex(lexStr);
    if (sp !== null) {
      const info = { dt: dt2, kind: 'number', value: sp, lexStr };
      if (useCache) __parseNumericInfoCache.set(key, info);
      return info;
    }
  }

  const num = Number(lexStr);
  if (Number.isNaN(num)) {
    if (useCache) __parseNumericInfoCache.set(key, null);
    return null;
  }

  // allow +/-Infinity for float/double
  if (dt2 === XSD_DECIMAL_DT && !Number.isFinite(num)) {
    if (useCache) __parseNumericInfoCache.set(key, null);
    return null;
  }

  const info = { dt: dt2, kind: 'number', value: num, lexStr };
  if (useCache) __parseNumericInfoCache.set(key, info);
  return info;
}

function numericRank(dt) {
  if (dt === XSD_INTEGER_DT) return 0;
  if (dt === XSD_DECIMAL_DT) return 1;
  if (dt === XSD_FLOAT_DT) return 2;
  if (dt === XSD_DOUBLE_DT) return 3;
  return -1;
}

function numericDatatypeOfTerm(t) {
  if (!(t instanceof Literal)) return null;
  const [lex, dt] = literalParts(t.value);

  if (dt !== null) {
    if (!isXsdNumericDatatype(dt)) return null;
    if (isXsdIntegerDatatype(dt)) return XSD_INTEGER_DT;
    if (dt === XSD_DECIMAL_DT || dt === XSD_FLOAT_DT || dt === XSD_DOUBLE_DT) return dt;
    return null;
  }

  // Untyped numeric token
  if (!looksLikeUntypedNumericTokenLex(lex)) return null;
  return numericDatatypeFromLex(lex);
}

function commonNumericDatatype(terms, outTerm) {
  let r = 0;
  const all = Array.isArray(terms) ? terms.slice() : [];
  if (outTerm) all.push(outTerm);

  for (const t of all) {
    const dt = numericDatatypeOfTerm(t);
    if (!dt) continue;
    const rr = numericRank(dt);
    if (rr > r) r = rr;
  }

  if (r === 3) return XSD_DOUBLE_DT;
  if (r === 2) return XSD_FLOAT_DT;
  if (r === 1) return XSD_DECIMAL_DT;
  return XSD_INTEGER_DT;
}

function makeNumericOutputLiteral(val, dt) {
  if (dt === XSD_INTEGER_DT) {
    if (typeof val === 'bigint') return internLiteral(val.toString());
    if (Number.isInteger(val)) return internLiteral(String(val));
    // If a non-integer sneaks in, promote to decimal.
    return internLiteral(`"${formatNum(val)}"^^<${XSD_DECIMAL_DT}>`);
  }

  if (dt === XSD_FLOAT_DT || dt === XSD_DOUBLE_DT) {
    const sp = formatXsdFloatSpecialLex(val);
    const lex = sp !== null ? sp : formatNum(val);
    return internLiteral(`"${lex}"^^<${dt}>`);
  }

  // decimal
  const lex = typeof val === 'bigint' ? val.toString() : formatNum(val);
  return internLiteral(`"${lex}"^^<${dt}>`);
}

function evalUnaryMathRel(g, subst, forwardFn, inverseFn /* may be null */) {
  const sIsUnbound = g.s instanceof Var || g.s instanceof Blank;
  const oIsUnbound = g.o instanceof Var || g.o instanceof Blank;

  const a = parseNum(g.s); // subject numeric?
  const b = parseNum(g.o); // object numeric?

  // Forward: s numeric => compute o
  if (a !== null) {
    const outVal = forwardFn(a);
    if (!Number.isFinite(outVal)) return [];

    let outDt = commonNumericDatatype([g.s], g.o);
    if (outDt === XSD_INTEGER_DT && !Number.isInteger(outVal)) outDt = XSD_DECIMAL_DT;

    if (g.o instanceof Var) {
      const s2 = __cloneSubst(subst);
      s2[g.o.name] = makeNumericOutputLiteral(outVal, outDt);
      return [s2];
    }
    if (g.o instanceof Blank) return [__cloneSubst(subst)];
    if (numEqualTerm(g.o, outVal)) return [__cloneSubst(subst)];
    return [];
  }

  // Reverse (bounded): o numeric => compute s
  if (b !== null && typeof inverseFn === 'function') {
    const inVal = inverseFn(b);
    if (!Number.isFinite(inVal)) return [];

    let inDt = commonNumericDatatype([g.o], g.s);
    if (inDt === XSD_INTEGER_DT && !Number.isInteger(inVal)) inDt = XSD_DECIMAL_DT;

    if (g.s instanceof Var) {
      const s2 = __cloneSubst(subst);
      s2[g.s.name] = makeNumericOutputLiteral(inVal, inDt);
      return [s2];
    }
    if (g.s instanceof Blank) return [__cloneSubst(subst)];
    if (numEqualTerm(g.s, inVal)) return [__cloneSubst(subst)];
    return [];
  }

  // Fully unbound: do *not* treat as immediately satisfiable.
  // In goal proving, succeeding with no bindings can let a conjunction
  // "pass" before other goals bind one side, preventing later evaluation
  // in the now-solvable direction. Instead, we fail here so the engine's
  // builtin deferral can retry the goal once variables are bound.
  if (sIsUnbound && oIsUnbound) return [];

  return [];
}

// ===========================================================================
// List builtin helpers
// ===========================================================================

function listAppendSplit(parts, resElems, subst) {
  if (!parts.length) {
    if (!resElems.length) return [__cloneSubst(subst)];
    return [];
  }
  const out = [];
  const n = resElems.length;
  for (let k = 0; k <= n; k++) {
    const left = new ListTerm(resElems.slice(0, k));
    const s1 = unifyTermListAppend(parts[0], left, subst);
    if (s1 === null) continue;
    const restElems = resElems.slice(k);
    out.push(...listAppendSplit(parts.slice(1), restElems, s1));
  }
  return out;
}

// ---------------------------------------------------------------------------
// RDF-list support for list:* builtins
// ---------------------------------------------------------------------------

function __rdfListObjectsForSP(facts, predIri, subj) {
  ensureFactIndexes(facts);
  // Engine indexes predicate buckets by predicate term id.
  const pk = internIri(predIri).__tid;
  const sk = termFastKey(subj);
  if (sk !== null) {
    const ps = facts.__byPS.get(pk);
    if (ps) {
      const bucket = ps.get(sk);
      if (bucket && bucket.length) return bucket.map((i) => facts[i].o);
    }
  }

  // Fallback scan (covers non-indexable terms)
  const pb = facts.__byPred.get(pk) || [];
  const out = [];
  for (const i of pb) {
    const tr = facts[i];
    if (termsEqual(tr.s, subj)) out.push(tr.o);
  }
  return out;
}

function __rdfListElemsFromNode(head, facts) {
  if (!(head instanceof Iri || head instanceof Blank)) return null;

  // Cache per fact-set (important in forward chaining)
  if (!Object.prototype.hasOwnProperty.call(facts, '__rdfListCache')) {
    Object.defineProperty(facts, '__rdfListCache', {
      value: new Map(),
      enumerable: false,
      writable: true,
      configurable: true,
    });
  }

  const key = termFastKey(head);
  if (key === null) return null;
  const cache = facts.__rdfListCache;
  if (cache.has(key)) return cache.get(key);

  const RDF_FIRST = RDF_NS + 'first';
  const RDF_REST = RDF_NS + 'rest';
  const RDF_NIL = RDF_NS + 'nil';

  const elems = [];
  const seen = new Set();
  let cur = head;

  // RDF graphs are sets: duplicate triples are semantically irrelevant.
  // In practice, users may concatenate files or repeat blocks, which can
  // duplicate rdf:first/rdf:rest statements. Treat identical duplicates as
  // a single value; but keep detection of *conflicting* values.
  function __uniqTerms(ts) {
    /** @type {any[]} */
    const out = [];
    for (const t of ts) {
      if (!out.some((u) => termsEqual(u, t))) out.push(t);
    }
    return out;
  }

  while (true) {
    if (cur instanceof Iri && cur.value === RDF_NIL) {
      cache.set(key, elems);
      return elems;
    }

    if (!(cur instanceof Iri || cur instanceof Blank)) {
      cache.set(key, null);
      return null;
    }

    const ck = termFastKey(cur);
    if (ck === null) {
      cache.set(key, null);
      return null;
    }
    if (seen.has(ck)) {
      cache.set(key, null);
      return null; // cycle
    }
    seen.add(ck);

    const firsts = __uniqTerms(__rdfListObjectsForSP(facts, RDF_FIRST, cur));
    const rests = __uniqTerms(__rdfListObjectsForSP(facts, RDF_REST, cur));

    if (firsts.length !== 1 || rests.length !== 1) {
      cache.set(key, null);
      return null;
    }

    elems.push(firsts[0]);
    const rest = rests[0];

    if (rest instanceof Iri && rest.value === RDF_NIL) {
      cache.set(key, elems);
      return elems;
    }

    // Mixed tail: rdf:rest can be an N3 list literal (e.g., (:b))
    if (rest instanceof ListTerm) {
      elems.push(...rest.elems);
      cache.set(key, elems);
      return elems;
    }
    if (rest instanceof OpenListTerm) {
      elems.push(...rest.prefix);
      elems.push(new Var(rest.tailVar));
      cache.set(key, elems);
      return elems;
    }

    cur = rest;
  }
}

function __listElemsForBuiltin(listLike, facts) {
  if (listLike instanceof ListTerm) return listLike.elems;
  if (listLike instanceof Iri || listLike instanceof Blank) return __rdfListElemsFromNode(listLike, facts);
  return null;
}

function __pushBuiltinDeltaLimited(out, delta, maxResults) {
  if (delta === null) return false;
  out.push(delta);
  return typeof maxResults === 'number' && maxResults > 0 && out.length >= maxResults;
}

function __collectListLikeTermsFromTerm(t, out, seen) {
  if (t instanceof ListTerm || t instanceof OpenListTerm) {
    const k = termFastKey(t);
    if (k === null || !seen.has(k)) {
      if (k !== null) seen.add(k);
      out.push(t);
    }
    if (t instanceof ListTerm) {
      for (const e of t.elems) __collectListLikeTermsFromTerm(e, out, seen);
    } else {
      for (const e of t.prefix) __collectListLikeTermsFromTerm(e, out, seen);
    }
    return;
  }
  if (t instanceof GraphTerm) {
    for (const tr of t.triples) {
      __collectListLikeTermsFromTerm(tr.s, out, seen);
      __collectListLikeTermsFromTerm(tr.p, out, seen);
      __collectListLikeTermsFromTerm(tr.o, out, seen);
    }
  }
}

function __collectListLikeTermsFromFacts(facts) {
  const out = [];
  const seen = new Set();
  for (const tr of facts) {
    __collectListLikeTermsFromTerm(tr.s, out, seen);
    __collectListLikeTermsFromTerm(tr.o, out, seen);
  }
  return out;
}

function evalListFirstLikeBuiltin(sTerm, oTerm, subst, facts, maxResults) {
  if (sTerm instanceof ListTerm) {
    if (!sTerm.elems.length) return [];
    const first = sTerm.elems[0];
    const s2 = unifyTerm(oTerm, first, subst);
    return s2 !== null ? [s2] : [];
  }

  // For a variable subject, enumerate already-existing collection terms.
  // This lets a rule body such as `_:x rdf:first 1; rdf:rest rdf:nil`
  // bind `_:x` to an N3 collection literal `(1)` used elsewhere as a term.
  // Also include ordinary rdf:first facts so the builtin path does not hide
  // RDF-serialized lists when the subject starts unbound.
  if (sTerm instanceof Var) {
    const out = [];

    for (const listTerm of __collectListLikeTermsFromFacts(facts)) {
      if (!(listTerm instanceof ListTerm) || !listTerm.elems.length) continue;
      let s2 = unifyTerm(sTerm, listTerm, subst);
      if (s2 === null) continue;
      s2 = unifyTerm(oTerm, listTerm.elems[0], s2);
      if (__pushBuiltinDeltaLimited(out, s2, maxResults)) return out;
    }

    const RDF_FIRST = RDF_NS + 'first';
    for (const tr of facts) {
      if (!(tr.p instanceof Iri) || tr.p.value !== RDF_FIRST) continue;
      let s2 = unifyTerm(sTerm, tr.s, subst);
      if (s2 === null) continue;
      s2 = unifyTerm(oTerm, tr.o, s2);
      if (__pushBuiltinDeltaLimited(out, s2, maxResults)) return out;
    }

    return out;
  }

  return [];
}

function evalListRestLikeBuiltin(sTerm, oTerm, subst, facts, maxResults) {
  // Closed list: (a b c) -> (b c)
  if (sTerm instanceof ListTerm) {
    if (!sTerm.elems.length) return [];
    const rest = new ListTerm(sTerm.elems.slice(1));
    const s2 = unifyTerm(oTerm, rest, subst);
    return s2 !== null ? [s2] : [];
  }

  // Open list: (a b ... ?T) -> (b ... ?T)
  if (sTerm instanceof OpenListTerm) {
    if (!sTerm.prefix.length) return [];
    if (sTerm.prefix.length === 1) {
      const s2 = unifyTerm(oTerm, new Var(sTerm.tailVar), subst);
      return s2 !== null ? [s2] : [];
    }
    const rest = new OpenListTerm(sTerm.prefix.slice(1), sTerm.tailVar);
    const s2 = unifyTerm(oTerm, rest, subst);
    return s2 !== null ? [s2] : [];
  }

  // See evalListFirstLikeBuiltin(): if the collection subject is still a
  // variable, enumerate known list literals and ordinary rdf:rest facts.
  if (sTerm instanceof Var) {
    const out = [];

    for (const listTerm of __collectListLikeTermsFromFacts(facts)) {
      if (!(listTerm instanceof ListTerm) || !listTerm.elems.length) continue;
      let s2 = unifyTerm(sTerm, listTerm, subst);
      if (s2 === null) continue;
      const rest = new ListTerm(listTerm.elems.slice(1));
      s2 = unifyTerm(oTerm, rest, s2);
      if (__pushBuiltinDeltaLimited(out, s2, maxResults)) return out;
    }

    const RDF_REST = RDF_NS + 'rest';
    for (const tr of facts) {
      if (!(tr.p instanceof Iri) || tr.p.value !== RDF_REST) continue;
      let s2 = unifyTerm(sTerm, tr.s, subst);
      if (s2 === null) continue;
      s2 = unifyTerm(oTerm, tr.o, s2);
      if (__pushBuiltinDeltaLimited(out, s2, maxResults)) return out;
    }

    return out;
  }

  return [];
}

// ===========================================================================
// RDF list materialization
// ===========================================================================

// Turn RDF Collections described with rdf:first/rdf:rest (+ rdf:nil) into ListTerm terms.
// This mutates triples/rules in-place so list:* builtins work on RDF-serialized lists too.
function materializeRdfLists(triples, forwardRules, backwardRules) {
  const RDF_FIRST = RDF_NS + 'first';
  const RDF_REST = RDF_NS + 'rest';
  const RDF_NIL = RDF_NS + 'nil';

  function nodeKey(t) {
    // Only rewrite anonymous RDF list nodes (blank nodes). Named list nodes
    // must keep their identity; list:* builtins can traverse rdf:first/rest.
    if (t instanceof Blank) return `b:${t.label}`;
    return null;
  }

  // Collect first/rest arcs from *input triples*
  const firstMap = new Map(); // key(subject) -> Term (object)
  const restMap = new Map(); // key(subject) -> Term (object)
  for (const tr of triples) {
    if (!(tr.p instanceof Iri)) continue;
    const k = nodeKey(tr.s);
    if (!k) continue;
    if (tr.p.value === RDF_FIRST) firstMap.set(k, tr.o);
    else if (tr.p.value === RDF_REST) restMap.set(k, tr.o);
  }
  if (!firstMap.size && !restMap.size) return;

  const cache = new Map(); // key(node) -> ListTerm
  const visiting = new Set(); // cycle guard

  function buildListForKey(k) {
    if (cache.has(k)) return cache.get(k);
    if (visiting.has(k)) return null; // cycle => not a well-formed list
    visiting.add(k);

    // rdf:nil => ()
    if (k === 'I:' + RDF_NIL) {
      const empty = new ListTerm([]);
      cache.set(k, empty);
      visiting.delete(k);
      return empty;
    }

    const head = firstMap.get(k);
    const tail = restMap.get(k);
    if (head === undefined || tail === undefined) {
      visiting.delete(k);
      return null; // not a full cons cell
    }

    const headTerm = rewriteTerm(head);

    let tailListElems = null;
    if (tail instanceof Iri && tail.value === RDF_NIL) {
      tailListElems = [];
    } else {
      const tk = nodeKey(tail);
      if (!tk) {
        visiting.delete(k);
        return null;
      }
      const tailList = buildListForKey(tk);
      if (!tailList) {
        visiting.delete(k);
        return null;
      }
      tailListElems = tailList.elems;
    }

    const out = new ListTerm([headTerm, ...tailListElems]);
    cache.set(k, out);
    visiting.delete(k);
    return out;
  }

  function rewriteTerm(t) {
    // rdf:nil is the empty list ()
    if (t instanceof Iri && t.value === RDF_NIL) return new ListTerm([]);
    // Replace list nodes (Blank/Iri) by their constructed ListTerm when possible
    const k = nodeKey(t);
    if (k) {
      const built = buildListForKey(k);
      if (built) return built;
      return t;
    }
    if (t instanceof ListTerm) {
      let changed = false;
      const elems = t.elems.map((e) => {
        const r = rewriteTerm(e);
        if (r !== e) changed = true;
        return r;
      });
      return changed ? new ListTerm(elems) : t;
    }
    if (t instanceof OpenListTerm) {
      let changed = false;
      const prefix = t.prefix.map((e) => {
        const r = rewriteTerm(e);
        if (r !== e) changed = true;
        return r;
      });
      return changed ? new OpenListTerm(prefix, t.tailVar) : t;
    }
    if (t instanceof GraphTerm) {
      for (const tr of t.triples) rewriteTriple(tr);
      return t;
    }
    return t;
  }

  function rewriteTriple(tr) {
    tr.s = rewriteTerm(tr.s);
    tr.p = rewriteTerm(tr.p);
    tr.o = rewriteTerm(tr.o);
  }

  // Pre-build all reachable list heads
  for (const k of firstMap.keys()) buildListForKey(k);

  // Rewrite input triples + rules in-place
  for (const tr of triples) rewriteTriple(tr);
  for (const r of forwardRules) {
    for (const tr of r.premise) rewriteTriple(tr);
    for (const tr of r.conclusion) rewriteTriple(tr);
  }
  for (const r of backwardRules) {
    for (const tr of r.premise) rewriteTriple(tr);
    for (const tr of r.conclusion) rewriteTriple(tr);
  }
}

// ===========================================================================
// Crypto builtin helpers
// ===========================================================================

function hashLiteralTerm(t, algo) {
  if (!(t instanceof Literal)) return null;
  const [lex] = literalParts(t.value);
  const input = stripQuotes(lex);
  try {
    const digest = nodeCrypto.createHash(algo).update(input, 'utf8').digest('hex');
    return internLiteral(JSON.stringify(digest));
  } catch {
    return null;
  }
}

function evalCryptoHashBuiltin(g, subst, algo) {
  const lit = hashLiteralTerm(g.s, algo);
  if (!lit) return [];
  if (g.o instanceof Var) {
    const s2 = __cloneSubst(subst);
    s2[g.o.name] = lit;
    return [s2];
  }
  const s2 = unifyTerm(g.o, lit, subst);
  return s2 !== null ? [s2] : [];
}

// ---------------------------------------------------------------------------
// log: scoped-closure priority helper
// ---------------------------------------------------------------------------
// When log:collectAllIn / log:forAllIn are used with an object that is a
// positive integer literal (>= 1), that number is treated as a *priority* (closure level).
// See the adapted semantics near those builtins.
function __logNaturalPriorityFromTerm(t) {
  const info = parseNumericLiteralInfo(t);
  if (!info) return null;
  if (info.dt !== XSD_INTEGER_DT) return null;

  const v = info.value;
  if (typeof v === 'bigint') {
    if (v < 1n) return null;
    if (v > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    return Number(v);
  }
  if (typeof v === 'number') {
    if (!Number.isInteger(v) || v < 1) return null;
    return v;
  }
  return null;
}

// ===========================================================================
// Builtin evaluation
// ===========================================================================
// Backward proof & builtins mutual recursion — declarations first

function __varCameFromBoundSubstitution(goalTerm, subst) {
  if (!(goalTerm instanceof Var)) return false;
  if (!subst || !Object.prototype.hasOwnProperty.call(subst, goalTerm.name)) return false;

  let cur = subst[goalTerm.name];
  const seen = new Set([goalTerm.name]);

  while (cur instanceof Var) {
    if (seen.has(cur.name)) return true;
    seen.add(cur.name);
    if (!Object.prototype.hasOwnProperty.call(subst, cur.name)) return true;
    cur = subst[cur.name];
  }

  return false;
}

function evalBuiltin(goal, subst, facts, backRules, depth, varGen, maxResults) {
  const g = applySubstTriple(goal, subst);
  const pv = iriValue(g.p);
  if (pv === null) return null;

  if (pv === OWL_NS + 'sameAs') return evalOwlSameAsBuiltin(g, subst, facts, maxResults);

  // Super restricted mode: disable *all* builtins except => / <= (log:implies / log:impliedBy)
  if (typeof getSuperRestrictedMode === 'function' && getSuperRestrictedMode()) {
    const allow1 = LOG_NS + 'implies';
    const allow2 = LOG_NS + 'impliedBy';
    if (pv !== allow1 && pv !== allow2) return [];
  }

  const registeredBuiltinResult = __evalRegisteredBuiltin(pv, g, subst, facts, backRules, depth, varGen, maxResults);
  if (registeredBuiltinResult !== null) return registeredBuiltinResult;

  // -----------------------------------------------------------------
  // 4.0 datatype: builtins (Eyeling datatype namespace)
  // -----------------------------------------------------------------

  if (pv === DT_NS + 'datatype') return evalDatatypeInspectionBuiltin(g, subst, 'datatype');
  if (pv === DT_NS + 'lexicalForm') return evalDatatypeInspectionBuiltin(g, subst, 'lexicalForm');
  if (pv === DT_NS + 'language') return evalDatatypeInspectionBuiltin(g, subst, 'language');
  if (pv === DT_NS + 'canonicalLiteral') return evalDatatypeInspectionBuiltin(g, subst, 'canonicalLiteral');
  if (pv === DT_NS + 'validForDatatype') return evalDatatypeValidityBuiltin(g, subst, true);
  if (pv === DT_NS + 'invalidForDatatype') return evalDatatypeValidityBuiltin(g, subst, false);
  if (pv === DT_NS + 'sameValueAs') return evalDatatypeValueComparisonBuiltin(g, subst, true);
  if (pv === DT_NS + 'differentValueFrom') return evalDatatypeValueComparisonBuiltin(g, subst, false);

  // -----------------------------------------------------------------
  // 4.1 crypto: builtins
  // -----------------------------------------------------------------

  // crypto:sha, crypto:md5, crypto:sha256, crypto:sha512
  // Digest builtins. crypto:sha uses SHA-1 per the N3/crypto convention.
  const cryptoAlgo =
    pv === CRYPTO_NS + 'sha'
      ? 'sha1'
      : pv === CRYPTO_NS + 'md5'
        ? 'md5'
        : pv === CRYPTO_NS + 'sha256'
          ? 'sha256'
          : pv === CRYPTO_NS + 'sha512'
            ? 'sha512'
            : null;
  if (cryptoAlgo) return evalCryptoHashBuiltin(g, subst, cryptoAlgo);

  // -----------------------------------------------------------------
  // 4.2 math: builtins
  // -----------------------------------------------------------------

  // math:greaterThan / lessThan / notLessThan / notGreaterThan / equalTo / notEqualTo
  const mathCmpOp =
    pv === MATH_NS + 'greaterThan'
      ? '>'
      : pv === MATH_NS + 'lessThan'
        ? '<'
        : pv === MATH_NS + 'notLessThan'
          ? '>='
          : pv === MATH_NS + 'notGreaterThan'
            ? '<='
            : pv === MATH_NS + 'equalTo'
              ? '=='
              : pv === MATH_NS + 'notEqualTo'
                ? '!='
                : null;
  if (mathCmpOp) return evalNumericComparisonBuiltin(g, subst, mathCmpOp);

  // math:sum
  // Schema: ( $s.i+ )+ math:sum $o-
  if (pv === MATH_NS + 'sum') {
    // We accept any (possibly empty) closed list here.
    if (!(g.s instanceof ListTerm)) return [];
    const xs = g.s.elems;

    // Special-case: (dateTime durationOrSeconds) math:sum dateTime
    // This mirrors EYE-style convenience for timestamp arithmetic.
    //
    // Notes:
    // - We treat xsd:duration as seconds via parseNumOrDuration (same model as math:difference).
    // - Output is normalized to UTC lexical form ("...Z"), consistent with other dateTime outputs.
    if (xs.length === 2) {
      const dt0 = parseDatetimeLike(xs[0]);
      const dt1 = parseDatetimeLike(xs[1]);

      if (dt0 !== null && dt1 === null) {
        const secs = parseNumOrDuration(xs[1]);
        if (secs !== null) {
          const outSecs = dt0.getTime() / 1000.0 + secs;
          const lex = time.utcIsoDateTimeStringFromEpochSeconds(outSecs);
          const lit = internLiteral(`"${lex}"^^<${XSD_NS}dateTime>`);
          if (g.o instanceof Var) {
            const s2 = __cloneSubst(subst);
            s2[g.o.name] = lit;
            return [s2];
          }
          const s2 = unifyTerm(g.o, lit, subst);
          return s2 !== null ? [s2] : [];
        }
      }

      if (dt1 !== null && dt0 === null) {
        const secs = parseNumOrDuration(xs[0]);
        if (secs !== null) {
          const outSecs = dt1.getTime() / 1000.0 + secs;
          const lex = time.utcIsoDateTimeStringFromEpochSeconds(outSecs);
          const lit = internLiteral(`"${lex}"^^<${XSD_NS}dateTime>`);
          if (g.o instanceof Var) {
            const s2 = __cloneSubst(subst);
            s2[g.o.name] = lit;
            return [s2];
          }
          const s2 = unifyTerm(g.o, lit, subst);
          return s2 !== null ? [s2] : [];
        }
      }
    }

    const dtOut0 = commonNumericDatatype(xs, g.o);

    // Exact integer mode
    if (dtOut0 === XSD_INTEGER_DT) {
      let total = 0n;
      for (const t of xs) {
        const v = parseIntLiteral(t);
        if (v === null) return [];
        total += v;
      }

      if (g.o instanceof Var) {
        const s2 = __cloneSubst(subst);
        s2[g.o.name] = makeNumericOutputLiteral(total, XSD_INTEGER_DT);
        return [s2];
      }
      if (g.o instanceof Blank) return [__cloneSubst(subst)];

      const oi = parseIntLiteral(g.o);
      if (oi !== null && oi === total) return [__cloneSubst(subst)];

      // Fallback numeric compare
      if (numEqualTerm(g.o, Number(total))) return [__cloneSubst(subst)];
      return [];
    }

    // Numeric mode (decimal/float/double)
    let total = 0.0;
    for (const t of xs) {
      const v = parseNum(t);
      if (v === null) return [];
      total += v;
    }

    let dtOut = dtOut0;
    if (dtOut === XSD_INTEGER_DT && !Number.isInteger(total)) dtOut = XSD_DECIMAL_DT;
    const lit = makeNumericOutputLiteral(total, dtOut);

    if (g.o instanceof Var) {
      const s2 = __cloneSubst(subst);
      s2[g.o.name] = lit;
      return [s2];
    }
    if (g.o instanceof Blank) return [__cloneSubst(subst)];
    if (numEqualTerm(g.o, total)) return [__cloneSubst(subst)];
    return [];
  }

  // math:product
  // Schema: ( $s.i+ )+ math:product $o-
  if (pv === MATH_NS + 'product') {
    // We accept any (possibly empty) closed list here.
    if (!(g.s instanceof ListTerm)) return [];
    const xs = g.s.elems;

    const dtOut0 = commonNumericDatatype(xs, g.o);

    // Exact integer mode
    if (dtOut0 === XSD_INTEGER_DT) {
      let prod = 1n;
      for (const t of xs) {
        const v = parseIntLiteral(t);
        if (v === null) return [];
        prod *= v;
      }

      if (g.o instanceof Var) {
        const s2 = __cloneSubst(subst);
        s2[g.o.name] = makeNumericOutputLiteral(prod, XSD_INTEGER_DT);
        return [s2];
      }
      if (g.o instanceof Blank) return [__cloneSubst(subst)];

      const oi = parseIntLiteral(g.o);
      if (oi !== null && oi === prod) return [__cloneSubst(subst)];
      if (numEqualTerm(g.o, Number(prod))) return [__cloneSubst(subst)];
      return [];
    }

    // Numeric mode (decimal/float/double)
    let prod = 1.0;
    for (const t of xs) {
      const v = parseNum(t);
      if (v === null) return [];
      prod *= v;
    }

    let dtOut = dtOut0;
    if (dtOut === XSD_INTEGER_DT && !Number.isInteger(prod)) dtOut = XSD_DECIMAL_DT;
    const lit = makeNumericOutputLiteral(prod, dtOut);

    if (g.o instanceof Var) {
      const s2 = __cloneSubst(subst);
      s2[g.o.name] = lit;
      return [s2];
    }
    if (g.o instanceof Blank) return [__cloneSubst(subst)];
    if (numEqualTerm(g.o, prod)) return [__cloneSubst(subst)];
    return [];
  }

  // math:difference
  // Schema: ( $s.1+ $s.2+ )+ math:difference $o-
  if (pv === MATH_NS + 'difference') {
    if (!(g.s instanceof ListTerm) || g.s.elems.length !== 2) return [];
    const [a0, b0] = g.s.elems;

    // 1) Date/datetime difference -> xsd:duration
    //
    // Emit a conservative seconds-only lexical form (e.g., "PT900S"^^xsd:duration).
    // This avoids day/month/year normalization ambiguity and still allows numeric
    // comparisons via parseNumOrDuration (used by math:lessThan, etc.).
    const aDt = parseDatetimeLike(a0);
    const bDt = parseDatetimeLike(b0);
    if (aDt !== null && bDt !== null) {
      const diffSecs = (aDt.getTime() - bDt.getTime()) / 1000.0;
      if (!Number.isFinite(diffSecs)) return [];

      const lit = formatDurationLiteralFromSeconds(diffSecs);

      if (g.o instanceof Var) {
        const s2 = __cloneSubst(subst);
        s2[g.o.name] = lit;
        return [s2];
      }
      const s2 = unifyTerm(g.o, lit, subst);
      return s2 !== null ? [s2] : [];
    }

    // 2) Date/datetime minus duration/seconds -> dateTime (keeps older functionality)
    if (aDt !== null) {
      const secs = parseNumOrDuration(b0);
      if (secs !== null) {
        const outSecs = aDt.getTime() / 1000.0 - secs;
        const lex = time.utcIsoDateTimeStringFromEpochSeconds(outSecs);
        const lit = internLiteral(`"${lex}"^^<${XSD_NS}dateTime>`);
        if (g.o instanceof Var) {
          const s2 = __cloneSubst(subst);
          s2[g.o.name] = lit;
          return [s2];
        }
        const s2 = unifyTerm(g.o, lit, subst);
        return s2 !== null ? [s2] : [];
      }
    }

    // 3) Exact integer difference (BigInt)
    const ai = parseIntLiteral(a0);
    const bi = parseIntLiteral(b0);
    if (ai !== null && bi !== null) {
      const ci = ai - bi;
      const lit = internLiteral(ci.toString());
      if (g.o instanceof Var) {
        const s2 = __cloneSubst(subst);
        s2[g.o.name] = lit;
        return [s2];
      }
      const s2 = unifyTerm(g.o, lit, subst);
      return s2 !== null ? [s2] : [];
    }

    // 4) Numeric difference (your “typed output + numeric compare” version)
    const a = parseNum(a0);
    const b = parseNum(b0);
    if (a === null || b === null) return [];

    const c = a - b;
    if (!Number.isFinite(c)) return [];

    // If you added commonNumericDatatype/makeNumericOutputLiteral, keep using them:
    if (typeof commonNumericDatatype === 'function' && typeof makeNumericOutputLiteral === 'function') {
      let dtOut = commonNumericDatatype([a0, b0], g.o);
      if (dtOut === XSD_INTEGER_DT && !Number.isInteger(c)) dtOut = XSD_DECIMAL_DT;
      const lit = makeNumericOutputLiteral(c, dtOut);

      if (g.o instanceof Var) {
        const s2 = __cloneSubst(subst);
        s2[g.o.name] = lit;
        return [s2];
      }
      if (g.o instanceof Blank) return [__cloneSubst(subst)];
      if (numEqualTerm(g.o, c)) return [__cloneSubst(subst)];
      return [];
    }

    // Fallback (if you *don’t* have those helpers yet):
    const lit = internLiteral(formatNum(c));
    if (g.o instanceof Var) {
      const s2 = __cloneSubst(subst);
      s2[g.o.name] = lit;
      return [s2];
    }
    const s2 = unifyTerm(g.o, lit, subst);
    return s2 !== null ? [s2] : [];
  }

  // math:quotient
  // Schema: ( $s.1+ $s.2+ )+ math:quotient $o-
  if (pv === MATH_NS + 'quotient') {
    if (!(g.s instanceof ListTerm) || g.s.elems.length !== 2) return [];
    const [a0, b0] = g.s.elems;

    const a = parseNum(a0);
    const b = parseNum(b0);
    if (a === null || b === null) return [];
    if (!Number.isFinite(a) || !Number.isFinite(b) || b === 0) return [];

    const c = a / b;
    if (!Number.isFinite(c)) return [];

    let dtOut = commonNumericDatatype([a0, b0], g.o);
    if (dtOut === XSD_INTEGER_DT && !Number.isInteger(c)) dtOut = XSD_DECIMAL_DT;
    const lit = makeNumericOutputLiteral(c, dtOut);

    if (g.o instanceof Var) {
      const s2 = __cloneSubst(subst);
      s2[g.o.name] = lit;
      return [s2];
    }
    if (g.o instanceof Blank) return [__cloneSubst(subst)];
    if (numEqualTerm(g.o, c)) return [__cloneSubst(subst)];
    return [];
  }

  // math:integerQuotient
  // Schema: ( $a $b ) math:integerQuotient $q
  // Cwm: divide first integer by second integer, ignoring remainder. :contentReference[oaicite:1]{index=1}
  if (pv === MATH_NS + 'integerQuotient') {
    if (!(g.s instanceof ListTerm) || g.s.elems.length !== 2) return [];
    const [a0, b0] = g.s.elems;

    // Prefer exact integer division using BigInt when possible
    const ai = parseIntLiteral(a0);
    const bi = parseIntLiteral(b0);
    if (ai !== null && bi !== null) {
      if (bi === 0n) return [];
      const q = ai / bi; // BigInt division truncates toward zero
      const lit = internLiteral(q.toString());
      if (g.o instanceof Var) {
        const s2 = __cloneSubst(subst);
        s2[g.o.name] = lit;
        return [s2];
      }
      if (g.o instanceof Blank) return [__cloneSubst(subst)];

      const oi = parseIntLiteral(g.o);
      if (oi !== null && oi === q) return [__cloneSubst(subst)];

      // Only do numeric compare when safe enough to convert
      const qNum = Number(q);
      if (Number.isFinite(qNum) && Math.abs(qNum) <= Number.MAX_SAFE_INTEGER) {
        if (numEqualTerm(g.o, qNum)) return [__cloneSubst(subst)];
      }

      const s2 = unifyTerm(g.o, lit, subst);
      return s2 !== null ? [s2] : [];
    }

    // Fallback: allow Number literals that still represent integers
    const a = parseNum(a0);
    const b = parseNum(b0);
    if (a === null || b === null) return [];
    if (!Number.isFinite(a) || !Number.isFinite(b) || b === 0) return [];
    if (!Number.isInteger(a) || !Number.isInteger(b)) return [];

    const q = Math.trunc(a / b);
    const lit = internLiteral(String(q));
    if (g.o instanceof Var) {
      const s2 = __cloneSubst(subst);
      s2[g.o.name] = lit;
      return [s2];
    }
    if (g.o instanceof Blank) return [__cloneSubst(subst)];

    if (numEqualTerm(g.o, q)) return [__cloneSubst(subst)];

    const s2 = unifyTerm(g.o, lit, subst);
    return s2 !== null ? [s2] : [];
  }

  // math:exponentiation
  // Schema: ( $base $exp ) math:exponentiation $result
  // Supports exact integer exponentiation via BigInt when both inputs are integers and exp >= 0.
  if (pv === MATH_NS + 'exponentiation') {
    if (!(g.s instanceof ListTerm) || g.s.elems.length !== 2) return [];
    const baseTerm = g.s.elems[0];
    const expTerm = g.s.elems[1];

    // 1) Exact integer mode (BigInt): (base exponent) -> result
    //    This avoids huge intermediate derivations for things like Ackermann(4,2).
    const baseI = parseIntLiteral(baseTerm);
    const expI = parseIntLiteral(expTerm);
    if (baseI !== null && expI !== null && expI >= 0n) {
      // Size guard: refuse powers that would almost certainly OOM.
      const estBits = estimatePowResultBits(baseI, expI);
      if (estBits > MAX_BIGINT_POW_RESULT_BITS) return [];

      let out;
      try {
        out = baseI ** expI;
      } catch {
        return [];
      }

      const lit = makeNumericOutputLiteral(out, XSD_INTEGER_DT);

      if (g.o instanceof Var) {
        const s2 = __cloneSubst(subst);
        s2[g.o.name] = lit;
        return [s2];
      }
      if (g.o instanceof Blank) return [__cloneSubst(subst)];

      const oi = parseIntLiteral(g.o);
      if (oi !== null && oi === out) return [__cloneSubst(subst)];

      const s2 = unifyTerm(g.o, lit, subst);
      return s2 !== null ? [s2] : [];
    }

    // 2) Numeric mode (Number): forward + limited inverse
    const a = parseNum(baseTerm);
    const b = a !== null ? parseNum(expTerm) : null;

    // Forward
    if (a !== null && b !== null) {
      const cVal = a ** b;
      if (!Number.isFinite(cVal)) return [];

      let dtOut = commonNumericDatatype([baseTerm, expTerm], g.o);
      if (dtOut === XSD_INTEGER_DT && !Number.isInteger(cVal)) dtOut = XSD_DECIMAL_DT;
      const lit = makeNumericOutputLiteral(cVal, dtOut);

      if (g.o instanceof Var) {
        const s2 = __cloneSubst(subst);
        s2[g.o.name] = lit;
        return [s2];
      }
      if (g.o instanceof Blank) return [__cloneSubst(subst)];
      if (numEqualTerm(g.o, cVal)) return [__cloneSubst(subst)];
    }

    // Inverse: solve exponent using logs (Number mode only)
    const c = parseNum(g.o);
    if (a !== null && expTerm instanceof Var && c !== null) {
      if (a > 0.0 && a !== 1.0 && c > 0.0) {
        const bVal = Math.log(c) / Math.log(a);
        if (!Number.isFinite(bVal)) return [];

        let dtB = commonNumericDatatype([baseTerm, g.o], expTerm);
        if (dtB === XSD_INTEGER_DT && !Number.isInteger(bVal)) dtB = XSD_DECIMAL_DT;

        const s2 = __cloneSubst(subst);
        s2[expTerm.name] = makeNumericOutputLiteral(bVal, dtB);
        return [s2];
      }
    }
    return [];
  }

  // math:absoluteValue
  if (pv === MATH_NS + 'absoluteValue') {
    const ai = parseIntLiteral(g.s);
    if (ai !== null) {
      const outVal = ai < 0n ? -ai : ai;
      const lit = makeNumericOutputLiteral(outVal, XSD_INTEGER_DT);

      if (g.o instanceof Var) {
        const s2 = __cloneSubst(subst);
        s2[g.o.name] = lit;
        return [s2];
      }
      if (g.o instanceof Blank) return [__cloneSubst(subst)];

      const oi = parseIntLiteral(g.o);
      if (oi !== null && oi === outVal) return [__cloneSubst(subst)];
      if (numEqualTerm(g.o, Number(outVal))) return [__cloneSubst(subst)];
      return [];
    }

    const a = parseNum(g.s);
    if (a === null) return [];

    const outVal = Math.abs(a);
    if (!Number.isFinite(outVal)) return [];

    let dtOut = commonNumericDatatype([g.s], g.o);
    if (dtOut === XSD_INTEGER_DT && !Number.isInteger(outVal)) dtOut = XSD_DECIMAL_DT;

    if (g.o instanceof Var) {
      const s2 = __cloneSubst(subst);
      s2[g.o.name] = makeNumericOutputLiteral(outVal, dtOut);
      return [s2];
    }
    if (g.o instanceof Blank) return [__cloneSubst(subst)];
    if (numEqualTerm(g.o, outVal)) return [__cloneSubst(subst)];
    return [];
  }

  // math:acos
  if (pv === MATH_NS + 'acos') {
    return evalUnaryMathRel(g, subst, Math.acos, Math.cos);
  }

  // math:asin
  if (pv === MATH_NS + 'asin') {
    return evalUnaryMathRel(g, subst, Math.asin, Math.sin);
  }

  // math:atan
  if (pv === MATH_NS + 'atan') {
    return evalUnaryMathRel(g, subst, Math.atan, Math.tan);
  }

  // math:sin  (inverse uses principal asin)
  if (pv === MATH_NS + 'sin') {
    return evalUnaryMathRel(g, subst, Math.sin, Math.asin);
  }

  // math:cos  (inverse uses principal acos)
  if (pv === MATH_NS + 'cos') {
    return evalUnaryMathRel(g, subst, Math.cos, Math.acos);
  }

  // math:tan  (inverse uses principal atan)
  if (pv === MATH_NS + 'tan') {
    return evalUnaryMathRel(g, subst, Math.tan, Math.atan);
  }

  // math:sinh / cosh / tanh (guard for JS availability)
  if (pv === MATH_NS + 'sinh') {
    if (typeof Math.sinh !== 'function' || typeof Math.asinh !== 'function') return [];
    return evalUnaryMathRel(g, subst, Math.sinh, Math.asinh);
  }
  if (pv === MATH_NS + 'cosh') {
    if (typeof Math.cosh !== 'function' || typeof Math.acosh !== 'function') return [];
    return evalUnaryMathRel(g, subst, Math.cosh, Math.acosh);
  }
  if (pv === MATH_NS + 'tanh') {
    if (typeof Math.tanh !== 'function' || typeof Math.atanh !== 'function') return [];
    return evalUnaryMathRel(g, subst, Math.tanh, Math.atanh);
  }

  // math:degrees (inverse is radians)
  if (pv === MATH_NS + 'degrees') {
    const toDeg = (rad) => (rad * 180.0) / Math.PI;
    const toRad = (deg) => (deg * Math.PI) / 180.0;
    return evalUnaryMathRel(g, subst, toDeg, toRad);
  }

  // math:negation (inverse is itself)
  if (pv === MATH_NS + 'negation') {
    const si = parseIntLiteral(g.s);
    if (si !== null) {
      const outVal = -si;
      const lit = makeNumericOutputLiteral(outVal, XSD_INTEGER_DT);
      if (g.o instanceof Var) {
        const s2 = __cloneSubst(subst);
        s2[g.o.name] = lit;
        return [s2];
      }
      if (g.o instanceof Blank) return [__cloneSubst(subst)];
      const oi = parseIntLiteral(g.o);
      if (oi !== null && oi === outVal) return [__cloneSubst(subst)];
      if (numEqualTerm(g.o, Number(outVal))) return [__cloneSubst(subst)];
      return [];
    }

    const oi = parseIntLiteral(g.o);
    if (oi !== null) {
      const inVal = -oi;
      const lit = makeNumericOutputLiteral(inVal, XSD_INTEGER_DT);
      if (g.s instanceof Var) {
        const s2 = __cloneSubst(subst);
        s2[g.s.name] = lit;
        return [s2];
      }
      if (g.s instanceof Blank) return [__cloneSubst(subst)];
      const si2 = parseIntLiteral(g.s);
      if (si2 !== null && si2 === inVal) return [__cloneSubst(subst)];
      if (numEqualTerm(g.s, Number(inVal))) return [__cloneSubst(subst)];
      return [];
    }

    const neg = (x) => -x;
    return evalUnaryMathRel(g, subst, neg, neg);
  }

  // math:remainder
  // Subject is a list (dividend divisor); object is the remainder.
  // Schema: ( $a $b ) math:remainder $r
  if (pv === MATH_NS + 'remainder') {
    if (!(g.s instanceof ListTerm) || g.s.elems.length !== 2) return [];
    const [a0, b0] = g.s.elems;

    // Prefer exact integer arithmetic (BigInt)
    const ai = parseIntLiteral(a0);
    const bi = parseIntLiteral(b0);
    if (ai !== null && bi !== null) {
      if (bi === 0n) return [];
      const r = ai % bi;
      const lit = makeNumericOutputLiteral(r, XSD_INTEGER_DT);

      if (g.o instanceof Var) {
        const s2 = __cloneSubst(subst);
        s2[g.o.name] = lit;
        return [s2];
      }
      if (g.o instanceof Blank) return [__cloneSubst(subst)];

      const oi = parseIntLiteral(g.o);
      if (oi !== null && oi === r) return [__cloneSubst(subst)];
      if (numEqualTerm(g.o, Number(r))) return [__cloneSubst(subst)];
      return [];
    }

    // Fallback: allow Number literals that still represent integers
    const a = parseNum(a0);
    const b = parseNum(b0);
    if (a === null || b === null) return [];
    if (!Number.isFinite(a) || !Number.isFinite(b) || b === 0) return [];
    if (!Number.isInteger(a) || !Number.isInteger(b)) return [];

    const rVal = a % b;
    const lit = makeNumericOutputLiteral(rVal, XSD_INTEGER_DT);

    if (g.o instanceof Var) {
      const s2 = __cloneSubst(subst);
      s2[g.o.name] = lit;
      return [s2];
    }
    if (g.o instanceof Blank) return [__cloneSubst(subst)];
    if (numEqualTerm(g.o, rVal)) return [__cloneSubst(subst)];
    return [];
  }

  // math:rounded
  // Round to nearest integer.
  // If there are two such numbers, then the one closest to positive infinity is returned.
  // Schema: $s+ math:rounded $o-
  // Note: spec says $o is xsd:integer, but we also accept any numeric $o that equals the rounded value.
  if (pv === MATH_NS + 'rounded') {
    const ai = parseIntLiteral(g.s);
    if (ai !== null) {
      const lit = makeNumericOutputLiteral(ai, XSD_INTEGER_DT);

      if (g.o instanceof Var) {
        const s2 = __cloneSubst(subst);
        s2[g.o.name] = lit;
        return [s2];
      }
      if (g.o instanceof Blank) return [__cloneSubst(subst)];

      const oi = parseIntLiteral(g.o);
      if (oi !== null && oi === ai) return [__cloneSubst(subst)];
      if (numEqualTerm(g.o, Number(ai))) return [__cloneSubst(subst)];

      const s2 = unifyTerm(g.o, lit, subst);
      return s2 !== null ? [s2] : [];
    }

    const a = parseNum(g.s);
    if (a === null) return [];
    if (Number.isNaN(a)) return [];

    const rVal = Math.round(a); // ties go toward +∞ in JS (e.g., -1.5 -> -1)
    const lit = internLiteral(String(rVal)); // integer token

    if (g.o instanceof Var) {
      const s2 = __cloneSubst(subst);
      s2[g.o.name] = lit;
      return [s2];
    }
    if (g.o instanceof Blank) return [__cloneSubst(subst)];

    // Accept typed numeric literals too (e.g., "3"^^xsd:float) if numerically equal.
    if (numEqualTerm(g.o, rVal)) return [__cloneSubst(subst)];

    // Fallback to strict unification
    const s2 = unifyTerm(g.o, lit, subst);
    return s2 !== null ? [s2] : [];
  }

  // -----------------------------------------------------------------
  // 4.3 time: builtins
  // -----------------------------------------------------------------

  // time:day
  // Gets as object the integer day component of the subject xsd:dateTime.
  // Schema: $s+ time:day $o-
  if (pv === TIME_NS + 'day') {
    const parts = parseXsdDateTimeLexParts(g.s);
    if (!parts) return [];
    const out = internLiteral(String(parts.day));

    if (g.o instanceof Var) {
      const s2 = __cloneSubst(subst);
      s2[g.o.name] = out;
      return [s2];
    }
    if (g.o instanceof Blank) return [__cloneSubst(subst)];

    const oi = parseIntLiteral(g.o);
    if (oi !== null) {
      try {
        if (oi === BigInt(parts.day)) return [__cloneSubst(subst)];
      } catch {}
    }

    const s2 = unifyTerm(g.o, out, subst);
    return s2 !== null ? [s2] : [];
  }

  // time:hour
  // Gets as object the integer hour component of the subject xsd:dateTime.
  // Schema: $s+ time:hour $o-
  if (pv === TIME_NS + 'hour') {
    const parts = parseXsdDateTimeLexParts(g.s);
    if (!parts) return [];
    const out = internLiteral(String(parts.hour));

    if (g.o instanceof Var) {
      const s2 = __cloneSubst(subst);
      s2[g.o.name] = out;
      return [s2];
    }
    if (g.o instanceof Blank) return [__cloneSubst(subst)];

    const oi = parseIntLiteral(g.o);
    if (oi !== null) {
      try {
        if (oi === BigInt(parts.hour)) return [__cloneSubst(subst)];
      } catch {}
    }

    const s2 = unifyTerm(g.o, out, subst);
    return s2 !== null ? [s2] : [];
  }

  // time:minute
  // Gets as object the integer minutes component of the subject xsd:dateTime.
  // Schema: $s+ time:minute $o-
  if (pv === TIME_NS + 'minute') {
    const parts = parseXsdDateTimeLexParts(g.s);
    if (!parts) return [];
    const out = internLiteral(String(parts.minute));

    if (g.o instanceof Var) {
      const s2 = __cloneSubst(subst);
      s2[g.o.name] = out;
      return [s2];
    }
    if (g.o instanceof Blank) return [__cloneSubst(subst)];

    const oi = parseIntLiteral(g.o);
    if (oi !== null) {
      try {
        if (oi === BigInt(parts.minute)) return [__cloneSubst(subst)];
      } catch {}
    }

    const s2 = unifyTerm(g.o, out, subst);
    return s2 !== null ? [s2] : [];
  }

  // time:month
  // Gets as object the integer month component of the subject xsd:dateTime.
  // Schema: $s+ time:month $o-
  if (pv === TIME_NS + 'month') {
    const parts = parseXsdDateTimeLexParts(g.s);
    if (!parts) return [];
    const out = internLiteral(String(parts.month));

    if (g.o instanceof Var) {
      const s2 = __cloneSubst(subst);
      s2[g.o.name] = out;
      return [s2];
    }
    if (g.o instanceof Blank) return [__cloneSubst(subst)];

    const oi = parseIntLiteral(g.o);
    if (oi !== null) {
      try {
        if (oi === BigInt(parts.month)) return [__cloneSubst(subst)];
      } catch {}
    }

    const s2 = unifyTerm(g.o, out, subst);
    return s2 !== null ? [s2] : [];
  }

  // time:second
  // Gets as object the integer seconds component of the subject xsd:dateTime.
  // Schema: $s+ time:second $o-
  if (pv === TIME_NS + 'second') {
    const parts = parseXsdDateTimeLexParts(g.s);
    if (!parts) return [];
    const out = internLiteral(String(parts.second));

    if (g.o instanceof Var) {
      const s2 = __cloneSubst(subst);
      s2[g.o.name] = out;
      return [s2];
    }
    if (g.o instanceof Blank) return [__cloneSubst(subst)];

    const oi = parseIntLiteral(g.o);
    if (oi !== null) {
      try {
        if (oi === BigInt(parts.second)) return [__cloneSubst(subst)];
      } catch {}
    }

    const s2 = unifyTerm(g.o, out, subst);
    return s2 !== null ? [s2] : [];
  }

  // time:timeZone
  // Gets as object the trailing timezone offset of the subject xsd:dateTime (e.g., "-05:00" or "Z").
  // Schema: $s+ time:timeZone $o-
  if (pv === TIME_NS + 'timeZone') {
    const parts = parseXsdDateTimeLexParts(g.s);
    if (!parts) return [];
    if (parts.tz === null) return [];
    const out = internLiteral(`"${parts.tz}"`);

    if (g.o instanceof Var) {
      const s2 = __cloneSubst(subst);
      s2[g.o.name] = out;
      return [s2];
    }
    if (g.o instanceof Blank) return [__cloneSubst(subst)];

    if (termsEqual(g.o, out)) return [__cloneSubst(subst)];

    // Also accept explicitly typed xsd:string literals.
    if (g.o instanceof Literal) {
      const [lexO, dtO] = literalParts(g.o.value);
      if (dtO === XSD_NS + 'string' && stripQuotes(lexO) === parts.tz) return [__cloneSubst(subst)];
    }
    return [];
  }

  // time:year
  // Gets as object the integer year component of the subject xsd:dateTime.
  // Schema: $s+ time:year $o-
  if (pv === TIME_NS + 'year') {
    const parts = parseXsdDateTimeLexParts(g.s);
    if (!parts) return [];
    const out = internLiteral(String(parts.yearStr));

    if (g.o instanceof Var) {
      const s2 = __cloneSubst(subst);
      s2[g.o.name] = out;
      return [s2];
    }
    if (g.o instanceof Blank) return [__cloneSubst(subst)];

    const oi = parseIntLiteral(g.o);
    if (oi !== null) {
      try {
        if (oi === BigInt(parts.yearStr)) return [__cloneSubst(subst)];
      } catch {}
    }

    const s2 = unifyTerm(g.o, out, subst);
    return s2 !== null ? [s2] : [];
  }

  // time:localTime
  // "" time:localTime ?D.  binds ?D to “now” as xsd:dateTime.
  if (pv === TIME_NS + 'localTime') {
    const now = time.getNowLex();

    if (g.o instanceof Var) {
      const s2 = __cloneSubst(subst);
      s2[g.o.name] = internLiteral(`"${now}"^^<${XSD_NS}dateTime>`);
      return [s2];
    }
    if (g.o instanceof Literal) {
      const [lexO] = literalParts(g.o.value);
      if (stripQuotes(lexO) === now) return [__cloneSubst(subst)];
    }
    return [];
  }

  // -----------------------------------------------------------------
  // 4.4 list: builtins
  // -----------------------------------------------------------------

  // list:append
  // true if and only if $o is the concatenation of all lists $s.i.
  // Schema: ( $s.i?[*] )+ list:append $o?
  if (pv === LIST_NS + 'append') {
    if (!(g.s instanceof ListTerm)) return [];
    const parts = g.s.elems;
    if (g.o instanceof ListTerm) {
      return listAppendSplit(parts, g.o.elems, subst);
    }
    const outElems = [];
    for (const part of parts) {
      if (!(part instanceof ListTerm)) return [];
      outElems.push(...part.elems);
    }
    const result = new ListTerm(outElems);
    if (g.o instanceof Var) {
      const s2 = __cloneSubst(subst);
      s2[g.o.name] = result;
      return [s2];
    }
    if (termsEqual(g.o, result)) return [__cloneSubst(subst)];
    return [];
  }

  // list:first and rdf:first
  // true iff $s is a list and $o is the first member of that list.
  // Schema: $s+ list:first $o-
  if (pv === LIST_NS + 'first') {
    const xs = __listElemsForBuiltin(g.s, facts);
    if (!xs || !xs.length) return [];
    const s2 = unifyTerm(g.o, xs[0], subst);
    return s2 !== null ? [s2] : [];
  }
  if (pv === RDF_NS + 'first') {
    return evalListFirstLikeBuiltin(g.s, g.o, subst, facts, maxResults);
  }

  // list:rest and rdf:rest
  // true iff $s is a (non-empty) list and $o is the rest (tail) of that list.
  // Schema: $s+ list:rest $o-
  if (pv === LIST_NS + 'rest') {
    if (g.s instanceof ListTerm || g.s instanceof OpenListTerm) return evalListRestLikeBuiltin(g.s, g.o, subst, facts, maxResults);
    const xs = __listElemsForBuiltin(g.s, facts);
    if (!xs || !xs.length) return [];
    const rest = new ListTerm(xs.slice(1));
    const s2 = unifyTerm(g.o, rest, subst);
    return s2 !== null ? [s2] : [];
  }
  if (pv === RDF_NS + 'rest') {
    return evalListRestLikeBuiltin(g.s, g.o, subst, facts, maxResults);
  }

  // list:iterate
  // Multi-solution builtin:
  // For a list subject $s, generate solutions by unifying $o with (index value).
  // This allows $o to be a variable (e.g., ?Y) or a pattern (e.g., (?i "Dewey")).
  if (pv === LIST_NS + 'iterate') {
    const xs = __listElemsForBuiltin(g.s, facts);
    if (!xs) return [];
    const outs = [];

    for (let i = 0; i < xs.length; i++) {
      const idxLit = internLiteral(String(i)); // 0-based
      const val = xs[i];

      // Fast path: object is exactly a 2-element list (idx, value)
      if (g.o instanceof ListTerm && g.o.elems.length === 2) {
        const [idxPat, valPat] = g.o.elems;

        const s1 = unifyTerm(idxPat, idxLit, subst);
        if (s1 === null) continue;

        // If value-pattern is ground after subst: require STRICT term equality
        const valPat2 = applySubstTerm(valPat, s1);
        if (isGroundTerm(valPat2)) {
          if (termsEqualNoIntDecimal(valPat2, val)) outs.push({ ...s1 });
          continue;
        }

        // Otherwise, allow normal unification/binding
        const s2 = unifyTerm(valPat, val, s1);
        if (s2 !== null) outs.push(s2);
        continue;
      }

      // Fallback: original behavior
      const pair = new ListTerm([idxLit, val]);
      const s2 = unifyTerm(g.o, pair, subst);
      if (s2 !== null) outs.push(s2);
    }

    return outs;
  }

  // list:last
  // true iff $s is a list and $o is the last member of that list.
  // Schema: $s+ list:last $o-
  if (pv === LIST_NS + 'last') {
    const xs = __listElemsForBuiltin(g.s, facts);
    if (!xs || !xs.length) return [];
    const last = xs[xs.length - 1];
    const s2 = unifyTerm(g.o, last, subst);
    return s2 !== null ? [s2] : [];
  }

  // list:memberAt
  // true iff $s.1 is a list, $s.2 is a valid index, and $o is the member at that index.
  // Schema: ( $s.1+ $s.2?[*] )+ list:memberAt $o?[*]
  if (pv === LIST_NS + 'memberAt') {
    if (!(g.s instanceof ListTerm) || g.s.elems.length !== 2) return [];
    const [listRef, indexTerm] = g.s.elems;

    const xs = __listElemsForBuiltin(listRef, facts);
    if (!xs) return [];
    const outs = [];

    for (let i = 0; i < xs.length; i++) {
      const idxLit = internLiteral(String(i)); // index starts at 0

      // --- index side: strict if ground, otherwise unify/bind
      let s1 = null;
      const idxPat2 = applySubstTerm(indexTerm, subst);
      if (isGroundTerm(idxPat2)) {
        if (!termsEqualNoIntDecimal(idxPat2, idxLit)) continue;
        s1 = __cloneSubst(subst);
      } else {
        s1 = unifyTerm(indexTerm, idxLit, subst);
        if (s1 === null) continue;
      }

      // --- value side: strict if ground, otherwise unify/bind
      const o2 = applySubstTerm(g.o, s1);
      if (isGroundTerm(o2)) {
        if (termsEqualNoIntDecimal(o2, xs[i])) outs.push({ ...s1 });
        continue;
      }

      const s2 = unifyTerm(g.o, xs[i], s1);
      if (s2 !== null) outs.push(s2);
    }

    return outs;
  }

  // list:remove
  // true iff $s.1 is a list and $o is that list with all occurrences of $s.2 removed.
  // Schema: ( $s.1+ $s.2+ )+ list:remove $o-
  if (pv === LIST_NS + 'remove') {
    if (!(g.s instanceof ListTerm) || g.s.elems.length !== 2) return [];
    const [listTerm, itemTerm] = g.s.elems;
    if (!(listTerm instanceof ListTerm)) return [];

    // item must be bound
    const item2 = applySubstTerm(itemTerm, subst);
    if (!isGroundTerm(item2)) return [];

    const xs = listTerm.elems;
    const filtered = [];
    for (const e of xs) {
      // strict term match (still allows plain "abc" == "abc"^^xsd:string)
      if (!termsEqualNoIntDecimal(e, item2)) filtered.push(e);
    }

    const resList = new ListTerm(filtered);
    const s2 = unifyTerm(g.o, resList, subst);
    return s2 !== null ? [s2] : [];
  }

  // list:member
  if (pv === LIST_NS + 'member') {
    const xs = __listElemsForBuiltin(g.s, facts);
    if (!xs) return [];
    const outs = [];
    for (const x of xs) {
      const s2 = unifyTerm(g.o, x, subst);
      if (s2 !== null) outs.push(s2);
    }
    return outs;
  }

  // list:in
  if (pv === LIST_NS + 'in') {
    if (!(g.o instanceof ListTerm)) return [];
    const outs = [];
    for (const x of g.o.elems) {
      const s2 = unifyTerm(g.s, x, subst);
      if (s2 !== null) outs.push(s2);
    }
    return outs;
  }

  // list:length  (strict: do not accept integer<->decimal matches for a ground object)
  if (pv === LIST_NS + 'length') {
    const xs = __listElemsForBuiltin(g.s, facts);
    if (!xs) return [];
    const nTerm = internLiteral(String(xs.length));

    const o2 = applySubstTerm(g.o, subst);
    if (isGroundTerm(o2)) {
      return termsEqualNoIntDecimal(o2, nTerm) ? [__cloneSubst(subst)] : [];
    }

    const s2 = unifyTerm(g.o, nTerm, subst);
    return s2 !== null ? [s2] : [];
  }

  // list:notMember
  if (pv === LIST_NS + 'notMember') {
    const xs = __listElemsForBuiltin(g.s, facts);
    if (!xs) return [];
    for (const el of xs) {
      if (unifyTerm(g.o, el, subst) !== null) return [];
    }
    return [__cloneSubst(subst)];
  }

  // list:reverse
  if (pv === LIST_NS + 'reverse') {
    // Forward: compute o from s
    if (g.s instanceof ListTerm) {
      const rev = [...g.s.elems].reverse();
      const rterm = new ListTerm(rev);
      const s2 = unifyTerm(g.o, rterm, subst);
      return s2 !== null ? [s2] : [];
    }

    const xs = __listElemsForBuiltin(g.s, facts);
    if (xs) {
      const rev = [...xs].reverse();
      const rterm = new ListTerm(rev);
      const s2 = unifyTerm(g.o, rterm, subst);
      return s2 !== null ? [s2] : [];
    }

    // Reverse: compute s from o (only for explicit list terms)
    if (g.o instanceof ListTerm) {
      const rev = [...g.o.elems].reverse();
      const rterm = new ListTerm(rev);
      const s2 = unifyTerm(g.s, rterm, subst);
      return s2 !== null ? [s2] : [];
    }
    return [];
  }

  // list:sort
  if (pv === LIST_NS + 'sort') {
    function cmpTermForSort(a, b) {
      if (a instanceof Literal && b instanceof Literal) {
        const [lexA] = literalParts(a.value);
        const [lexB] = literalParts(b.value);
        const sa = stripQuotes(lexA);
        const sb = stripQuotes(lexB);
        const na = Number(sa);
        const nb = Number(sb);
        if (!Number.isNaN(na) && !Number.isNaN(nb)) {
          if (na < nb) return -1;
          if (na > nb) return 1;
          return 0;
        }
        if (sa < sb) return -1;
        if (sa > sb) return 1;
        return 0;
      }
      if (a instanceof ListTerm && b instanceof ListTerm) {
        const xs = a.elems;
        const ys = b.elems;
        let i = 0;
        // lexicographic
        while (true) {
          if (i >= xs.length && i >= ys.length) return 0;
          if (i >= xs.length) return -1;
          if (i >= ys.length) return 1;
          const c = cmpTermForSort(xs[i], ys[i]);
          if (c !== 0) return c;
          i++;
        }
      }
      if (a instanceof Iri && b instanceof Iri) {
        if (a.value < b.value) return -1;
        if (a.value > b.value) return 1;
        return 0;
      }
      // lists before non-lists
      if (a instanceof ListTerm && !(b instanceof ListTerm)) return -1;
      if (!(a instanceof ListTerm) && b instanceof ListTerm) return 1;
      const sa = JSON.stringify(a);
      const sb = JSON.stringify(b);
      if (sa < sb) return -1;
      if (sa > sb) return 1;
      return 0;
    }

    let inputList;
    if (g.s instanceof ListTerm) inputList = g.s.elems;
    else if (g.o instanceof ListTerm) inputList = g.o.elems;
    else return [];

    if (!inputList.every((e) => isGroundTerm(e))) return [];

    const sortedList = [...inputList].sort(cmpTermForSort);
    const sortedTerm = new ListTerm(sortedList);
    if (g.s instanceof ListTerm) {
      const s2 = unifyTerm(g.o, sortedTerm, subst);
      return s2 !== null ? [s2] : [];
    }
    if (g.o instanceof ListTerm) {
      const s2 = unifyTerm(g.s, sortedTerm, subst);
      return s2 !== null ? [s2] : [];
    }
    return [];
  }

  // list:map
  if (pv === LIST_NS + 'map') {
    if (!(g.s instanceof ListTerm) || g.s.elems.length !== 2) return [];
    const [inputTerm, predTerm] = g.s.elems;
    if (!(inputTerm instanceof ListTerm)) return [];
    const inputList = inputTerm.elems;
    if (!(predTerm instanceof Iri)) return [];
    const pred = internIri(predTerm.value);

    // Allow mapping *any* predicate (not just builtins).
    // Semantics: for each input element `el`, collect *all* solutions of `el pred ?y`
    // (facts, rules, and builtins), in order, and concatenate them into the output list.
    // If an element has no solutions, it contributes nothing.
    if (!inputList.every((e) => isGroundTerm(e))) return [];

    const results = [];
    for (const el of inputList) {
      const yvar = new Var('mapY');
      const goal2 = new Triple(el, pred, yvar);
      const sols = proveGoals([goal2], subst, facts, backRules, depth + 1, [], varGen);

      for (const sol of sols) {
        const yval = applySubstTerm(yvar, sol);
        if (yval instanceof Var) continue;
        results.push(yval);
      }
    }

    const outList = new ListTerm(results);
    const s2 = unifyTerm(g.o, outList, subst);
    return s2 !== null ? [s2] : [];
  }

  // list:firstRest
  if (pv === LIST_NS + 'firstRest') {
    if (g.s instanceof ListTerm) {
      if (!g.s.elems.length) return [];
      const first = g.s.elems[0];
      const rest = new ListTerm(g.s.elems.slice(1));
      const pair = new ListTerm([first, rest]);
      const s2 = unifyTerm(g.o, pair, subst);
      return s2 !== null ? [s2] : [];
    }
    if (g.o instanceof ListTerm && g.o.elems.length === 2) {
      const first = g.o.elems[0];
      const rest = g.o.elems[1];
      if (rest instanceof ListTerm) {
        const n = rest.elems.length;
        const xs = new Array(n + 1);
        xs[0] = first;
        for (let i = 0; i < n; i++) xs[i + 1] = rest.elems[i];
        const constructed = new ListTerm(xs);
        const s2 = unifyTerm(g.s, constructed, subst);
        return s2 !== null ? [s2] : [];
      }
      if (rest instanceof Var) {
        const constructed = new OpenListTerm([first], rest.name);
        const s2 = unifyTerm(g.s, constructed, subst);
        return s2 !== null ? [s2] : [];
      }
      if (rest instanceof OpenListTerm) {
        const n = rest.prefix.length;
        const newPrefix = new Array(n + 1);
        newPrefix[0] = first;
        for (let i = 0; i < n; i++) newPrefix[i + 1] = rest.prefix[i];
        const constructed = new OpenListTerm(newPrefix, rest.tailVar);
        const s2 = unifyTerm(g.s, constructed, subst);
        return s2 !== null ? [s2] : [];
      }
    }
    return [];
  }

  // -----------------------------------------------------------------
  // 4.5 log: builtins
  // -----------------------------------------------------------------

  // log:equalTo
  if (pv === LOG_NS + 'equalTo') {
    const s2 = unifyTerm(goal.s, goal.o, subst);
    if (s2 !== null) return [s2];
    return numericTermsEqualWithinRoundoff(g.s, g.o) ? [__cloneSubst(subst)] : [];
  }

  // log:notEqualTo
  if (pv === LOG_NS + 'notEqualTo') {
    const s2 = unifyTerm(goal.s, goal.o, subst);
    if (s2 !== null || numericTermsEqualWithinRoundoff(g.s, g.o)) return [];
    return [__cloneSubst(subst)];
  }

  // log:conjunction
  // Schema: ( $s.i+ )+ log:conjunction $o?
  // $o is a formula containing a copy of each formula in the subject list.
  // Duplicates are removed.
  if (pv === LOG_NS + 'conjunction') {
    if (!(g.s instanceof ListTerm)) return [];

    const parts = g.s.elems;
    if (!parts.length) return [];

    /** @type {Triple[]} */
    const merged = [];

    // Fast-path dedup for IRI/Literal-only triples.
    const fastKeySet = new Set();

    for (const part of parts) {
      // Support the empty formula token `true`.
      if (part instanceof Literal && part.value === 'true') continue;

      if (!(part instanceof GraphTerm)) return [];

      for (const tr of part.triples) {
        const k = tripleFastKey(tr);
        if (k !== null) {
          if (fastKeySet.has(k)) continue;
          fastKeySet.add(k);
          merged.push(tr);
          continue;
        }

        // Fallback: structural equality (still respects plain-string == xsd:string).
        let dup = false;
        for (const ex of merged) {
          if (triplesEqual(tr, ex)) {
            dup = true;
            break;
          }
        }
        if (!dup) merged.push(tr);
      }
    }

    const outFormula = new GraphTerm(merged);

    // Allow blank nodes as a don't-care output (common in builtin schemas).
    if (g.o instanceof Blank) return [__cloneSubst(subst)];

    const s2 = unifyTerm(g.o, outFormula, subst);
    return s2 !== null ? [s2] : [];
  }

  // log:conclusion
  // Schema: $s+ log:conclusion $o?
  // $o is the deductive closure of the subject formula $s (including rule inferences).
  if (pv === LOG_NS + 'conclusion') {
    // Accept 'true' as the empty formula.
    let inFormula = null;
    if (g.s instanceof GraphTerm) inFormula = g.s;
    else if (g.s instanceof Literal && g.s.value === 'true') inFormula = new GraphTerm([]);
    else return [];

    const conclusion = computeConclusionFromFormula(inFormula);
    if (!(conclusion instanceof GraphTerm)) return [];

    if (g.o instanceof Var) {
      const s2 = __cloneSubst(subst);
      s2[g.o.name] = conclusion;
      return [s2];
    }
    if (g.o instanceof Blank) return [__cloneSubst(subst)];

    const s2 = unifyTerm(g.o, conclusion, subst);
    return s2 !== null ? [s2] : [];
  }

  // log:content
  // Schema: $s+ log:content $o?
  // Dereferences $s and returns the online resource as an xsd:string.
  if (pv === LOG_NS + 'content') {
    const iri = iriValue(g.s);
    if (iri === null) return [];
    const docIri = deref.stripFragment(iri);

    const text = deref.derefTextSync(docIri);
    if (typeof text !== 'string') return [];

    const lit = internLiteral(`${JSON.stringify(text)}^^<${XSD_NS}string>`);

    if (g.o instanceof Var) {
      const s2 = __cloneSubst(subst);
      s2[g.o.name] = lit;
      return [s2];
    }
    if (g.o instanceof Blank) return [__cloneSubst(subst)];

    const s2 = unifyTerm(g.o, lit, subst);
    return s2 !== null ? [s2] : [];
  }

  // log:semantics
  // Schema: $s+ log:semantics $o?
  // Dereferences $s, parses the retrieved resource, and returns it as a formula.
  if (pv === LOG_NS + 'semantics') {
    const iri = iriValue(g.s);
    if (iri === null) return [];
    const docIri = deref.stripFragment(iri);

    const formula = deref.derefSemanticsSync(docIri);
    if (!(formula instanceof GraphTerm)) return [];

    // Avoid variable capture between the returned quoted formula and the
    // surrounding proof environment.
    const formulaStd = standardizeTermApart(formula, varGen);
    if (g.o instanceof Blank) return [__cloneSubst(subst)];

    const s2 = unifyTerm(g.o, formulaStd, subst);
    return s2 !== null ? [s2] : [];
  }

  // log:semanticsOrError
  // Schema: $s+ log:semanticsOrError $o?
  // Like log:semantics, but yields an xsd:string error message on failure.
  if (pv === LOG_NS + 'semanticsOrError') {
    const iri = iriValue(g.s);
    if (iri === null) return [];

    const docIri = deref.stripFragment(iri);
    let term = deref.derefSemanticsOrError(docIri);

    // Avoid variable capture between the returned quoted formula and the
    // surrounding proof environment.
    if (term instanceof GraphTerm) term = standardizeTermApart(term, varGen);

    if (g.o instanceof Blank) return [__cloneSubst(subst)];

    const s2 = unifyTerm(g.o, term, subst);
    return s2 !== null ? [s2] : [];
  }

  // log:parsedAsN3
  // Schema: $s+ log:parsedAsN3 $o-
  // Parses the subject xsd:string as N3 and returns it as a formula.
  if (pv === LOG_NS + 'parsedAsN3') {
    const txt = termToJsXsdStringNoLang(g.s);
    if (txt === null) return [];

    let formula;
    try {
      // No external base is specified in the builtin definition; the parsed
      // string may contain its own @base / @prefix directives.
      formula = deref.parseSemanticsToFormula(txt, '');
    } catch {
      return [];
    }

    // Avoid variable capture between the parsed quoted formula and the
    // surrounding proof environment.
    formula = standardizeTermApart(formula, varGen);

    if (g.o instanceof Blank) return [__cloneSubst(subst)];

    const s2 = unifyTerm(g.o, formula, subst);
    return s2 !== null ? [s2] : [];
  }

  // log:rawType
  // Schema: $s+ log:rawType $o-
  // Mirrors EYE's blank-node distinction in addition to the N3 spec's core
  // Formula/Literal/List/Other categories.
  if (pv === LOG_NS + 'rawType') {
    if (g.s instanceof Var && !__varCameFromBoundSubstitution(goal.s, subst)) return [];

    let ty;
    if (g.s instanceof GraphTerm) ty = internIri(LOG_NS + 'Formula');
    else if (g.s instanceof Literal) ty = internIri(LOG_NS + 'Literal');
    else if (g.s instanceof ListTerm || g.s instanceof OpenListTerm) ty = internIri(RDF_NS + 'List');
    else if (g.s instanceof Blank) {
      ty = internIri(LOG_NS + (g.s.blankNodeKind === 'unlabeled' ? 'UnlabeledBlankNode' : 'LabeledBlankNode'));
    } else ty = internIri(LOG_NS + 'Other');

    if (g.o instanceof Var) {
      const s2 = __cloneSubst(subst);
      s2[g.o.name] = ty;
      return [s2];
    }
    if (g.o instanceof Blank) return [__cloneSubst(subst)];

    const s2 = unifyTerm(g.o, ty, subst);
    return s2 !== null ? [s2] : [];
  }

  // log:dtlit
  // Schema: ( $s.1? $s.2? )? log:dtlit $o?
  // true iff $o is a datatyped literal with string value $s.1 and datatype IRI $s.2
  if (pv === LOG_NS + 'dtlit') {
    // Fully unbound (both arguments '?'-mode): treat as satisfiable, succeed once.
    // Required by notation3tests "success-fullUnbound-*".
    if (g.s instanceof Var && g.o instanceof Var) return [__cloneSubst(subst)];

    const results = [];

    // Direction 1: object literal -> subject list (string, datatype)
    if (g.o instanceof Literal) {
      const [oLex, oDt0] = literalParts(g.o.value);
      let oDt = oDt0;

      // literalParts() strips @lang into the lexical part and leaves dt null,
      // but RDF 1.1 language-tagged strings have datatype rdf:langString.
      if (oDt === null) {
        if (literalHasLangTag(g.o.value)) oDt = RDF_NS + 'langString';
        else if (isPlainStringLiteralValue(g.o.value)) oDt = XSD_NS + 'string';
        else oDt = inferDatatypeForShorthandLexical(oLex);
      }

      if (oDt !== null) {
        const strLit = isQuotedLexical(oLex) ? internLiteral(oLex) : makeStringLiteral(String(oLex));
        const subjList = new ListTerm([strLit, internIri(oDt)]);
        const s2 = unifyTerm(goal.s, subjList, subst);
        if (s2 !== null) results.push(s2);
      }
    }

    // Direction 2: subject list -> object literal
    if (g.s instanceof ListTerm && g.s.elems.length === 2) {
      const a = g.s.elems[0];
      const b = g.s.elems[1];

      if (a instanceof Literal && b instanceof Iri) {
        const [sLex, sDt0] = literalParts(a.value);

        // $s.1 must be xsd:string (plain or ^^xsd:string), not language-tagged.
        const okString = (sDt0 === null && isPlainStringLiteralValue(a.value)) || sDt0 === XSD_NS + 'string';
        if (okString) {
          const dtIri = b.value;
          // For xsd:string, prefer the plain string literal form.
          const outLit = dtIri === XSD_NS + 'string' ? internLiteral(sLex) : internLiteral(`${sLex}^^<${dtIri}>`);
          const s2 = unifyTerm(goal.o, outLit, subst);
          if (s2 !== null) results.push(s2);
        }
      }
    }

    return results;
  }

  // log:langlit
  // Schema: ( $s.1? $s.2? )? log:langlit $o?
  // true iff $o is a language-tagged literal with string value $s.1 and language tag $s.2
  if (pv === LOG_NS + 'langlit') {
    // Fully unbound (both arguments '?'-mode): treat as satisfiable, succeed once.
    if (g.s instanceof Var && g.o instanceof Var) return [__cloneSubst(subst)];
    const results = [];
    const LANG_RE = /^[A-Za-z]+(?:-[A-Za-z0-9]+)*$/; // (same notion as literalParts/literalHasLangTag)

    function extractLangTag(litVal) {
      if (typeof litVal !== 'string') return null;
      if (!literalHasLangTag(litVal)) return null;
      const lastQuote = litVal.lastIndexOf('"');
      if (lastQuote < 0) return null;
      const after = lastQuote + 1;
      if (after >= litVal.length || litVal[after] !== '@') return null;
      const tag = litVal.slice(after + 1);
      if (!LANG_RE.test(tag)) return null;
      return tag;
    }

    // Direction 1: object language-tagged literal -> subject list (string, langtag)
    if (g.o instanceof Literal) {
      const tag = extractLangTag(g.o.value);
      if (tag !== null) {
        const [oLex] = literalParts(g.o.value); // strips @lang into lexical part
        const strLit = isQuotedLexical(oLex) ? internLiteral(oLex) : makeStringLiteral(String(oLex));
        const langLit = makeStringLiteral(tag);
        const subjList = new ListTerm([strLit, langLit]);
        const s2 = unifyTerm(goal.s, subjList, subst);
        if (s2 !== null) results.push(s2);
      }
    }

    // Direction 2: subject list -> object language-tagged literal
    if (g.s instanceof ListTerm && g.s.elems.length === 2) {
      const a = g.s.elems[0]; // string
      const b = g.s.elems[1]; // lang tag string
      if (a instanceof Literal && b instanceof Literal) {
        const [sLex, sDt0] = literalParts(a.value);
        const okString = (sDt0 === null && isPlainStringLiteralValue(a.value)) || sDt0 === XSD_NS + 'string';
        const [langLex, langDt0] = literalParts(b.value);
        const okLang = (langDt0 === null && isPlainStringLiteralValue(b.value)) || langDt0 === XSD_NS + 'string';
        if (okString && okLang) {
          const tag = stripQuotes(langLex);
          if (LANG_RE.test(tag)) {
            const outLit = internLiteral(`${sLex}@${tag}`);
            const s2 = unifyTerm(goal.o, outLit, subst);
            if (s2 !== null) results.push(s2);
          }
        }
      }
    }
    return results;
  }

  // log:implies — expose internal forward rules as data
  if (pv === LOG_NS + 'implies') {
    const allFw = backRules.__allForwardRules || [];
    const results = [];

    for (const r0 of allFw) {
      if (!r0.isForward) continue;

      // fresh copy of the rule with fresh variable names
      const r = standardizeRule(r0, varGen);

      const premF = new GraphTerm(r.premise);
      const concTerm = r0.isFuse ? internLiteral('false') : new GraphTerm(r.conclusion);

      // unify subject with the premise formula
      let s2 = unifyTerm(goal.s, premF, subst);
      if (s2 === null) continue;

      // unify object with the conclusion formula
      s2 = unifyTerm(goal.o, concTerm, s2);
      if (s2 === null) continue;

      results.push(s2);
    }

    // Also match quoted log:implies triples present as data in the current scope.
    if (facts && typeof facts.length === 'number') {
      ensureFactIndexes(facts);
      const pb = facts.__byPred.get(goal.p.__tid) || [];
      for (const idx of pb) {
        const tr = facts[idx];

        let s2 = unifyTerm(goal.s, tr.s, subst);
        if (s2 === null) continue;

        s2 = unifyTerm(goal.o, tr.o, s2);
        if (s2 === null) continue;

        results.push(s2);
      }
    }

    return results;
  }

  // log:impliedBy — expose internal backward rules as data
  if (pv === LOG_NS + 'impliedBy') {
    const allBw = backRules.__allBackwardRules || backRules;
    const results = [];

    for (const r0 of allBw) {
      if (r0.isForward) continue; // only backward rules

      // fresh copy of the rule with fresh variable names
      const r = standardizeRule(r0, varGen);

      // For backward rules, r.conclusion is the head, r.premise is the body
      const headF = new GraphTerm(r.conclusion);
      const bodyF = new GraphTerm(r.premise);

      // unify subject with the head formula
      let s2 = unifyTerm(goal.s, headF, subst);
      if (s2 === null) continue;

      // unify object with the body formula
      s2 = unifyTerm(goal.o, bodyF, s2);
      if (s2 === null) continue;

      results.push(s2);
    }

    // Also match quoted log:impliedBy triples present as data in the current scope.
    if (facts && typeof facts.length === 'number') {
      ensureFactIndexes(facts);
      const pb = facts.__byPred.get(goal.p.__tid) || [];
      for (const idx of pb) {
        const tr = facts[idx];

        let s2 = unifyTerm(goal.s, tr.s, subst);
        if (s2 === null) continue;

        s2 = unifyTerm(goal.o, tr.o, s2);
        if (s2 === null) continue;

        results.push(s2);
      }
    }

    return results;
  }

  // log:includes
  // Schema: $s? log:includes $o+
  // Object may be a concrete formula or the literal `true` (empty formula).
  //
  // Priority / closure semantics (subject-driven):
  //   - subject = GraphTerm: explicit scope, run immediately (no closure gating)
  //   - subject = positive integer literal N (>= 1): delay until saturated closure level >= N
  //   - subject = Var: treat as priority 1 (do not bind)
  //   - any other subject: invalid, so the builtin fails
  if (pv === LOG_NS + 'includes') {
    let scopeFacts = null;
    let scopeBackRules = backRules;

    if (g.s instanceof GraphTerm) {
      // Explicit scope graph: immediate, and do not use rules outside the quoted graph.
      scopeFacts = g.s.triples.slice();
      ensureFactIndexes(scopeFacts);
      Object.defineProperty(scopeFacts, '__scopedSnapshot', {
        value: scopeFacts,
        enumerable: false,
        writable: true,
      });
      const lvlHere = facts && typeof facts.__scopedClosureLevel === 'number' ? facts.__scopedClosureLevel : 0;
      Object.defineProperty(scopeFacts, '__scopedClosureLevel', {
        value: lvlHere,
        enumerable: false,
        writable: true,
      });
      scopeBackRules = [];
    } else {
      // Priority-gated scope: query the frozen snapshot for the requested closure level.
      let prio = 1;
      if (g.s instanceof Var) {
        prio = 1; // do not bind
      } else {
        const p0 = __logNaturalPriorityFromTerm(g.s);
        if (p0 === null) return [];
        prio = p0;
      }

      const snap = facts.__scopedSnapshot || null;
      const lvl = (facts && typeof facts.__scopedClosureLevel === 'number' && facts.__scopedClosureLevel) || 0;
      if (!snap) return []; // DELAY until snapshot exists
      if (lvl < prio) return []; // DELAY until saturated closure prio exists
      scopeFacts = snap;
    }

    // Empty formula is always included (but may be priority-gated above).
    if (g.o instanceof Literal && g.o.value === 'true') return [__cloneSubst(subst)];
    if (!(g.o instanceof GraphTerm)) return [];

    const visited2 = [];
    const keepVars = new Set();
    if (g.s instanceof GraphTerm) __builtinCollectVarsInTriples(g.s.triples, keepVars);

    const goalTriples = __prepareQuotedPatternTriples(goal.o, subst, varGen);
    const goalVariants = __expandScopedVarPredicateGoals(goalTriples);
    const out = [];
    for (const variant of goalVariants) {
      const sols = proveGoals(
        variant.goals,
        __cloneSubst(subst),
        scopeFacts,
        scopeBackRules,
        depth + 1,
        visited2,
        varGen,
        maxResults,
        keepVars.size ? { keepVars } : undefined,
      );
      for (const s2 of sols) {
        const merged = { ...s2 };
        let ok = true;
        if (variant.bind) {
          for (const [k, v] of Object.entries(variant.bind)) {
            if (Object.prototype.hasOwnProperty.call(merged, k) && !termsEqual(merged[k], v)) {
              ok = false;
              break;
            }
            merged[k] = v;
          }
        }
        if (!ok) continue;
        out.push(merged);
        if (typeof maxResults === 'number' && maxResults > 0 && out.length >= maxResults) return out;
      }
    }
    return out;
  }

  // log:notIncludes
  // Schema: $s? log:notIncludes $o+
  //
  // Priority / closure semantics (subject-driven): same as log:includes above.
  if (pv === LOG_NS + 'notIncludes') {
    let scopeFacts = null;
    let scopeBackRules = backRules;

    if (g.s instanceof GraphTerm) {
      // Explicit scope graph: immediate, and do not use rules outside the quoted graph.
      scopeFacts = g.s.triples.slice();
      ensureFactIndexes(scopeFacts);
      Object.defineProperty(scopeFacts, '__scopedSnapshot', {
        value: scopeFacts,
        enumerable: false,
        writable: true,
      });
      const lvlHere = facts && typeof facts.__scopedClosureLevel === 'number' ? facts.__scopedClosureLevel : 0;
      Object.defineProperty(scopeFacts, '__scopedClosureLevel', {
        value: lvlHere,
        enumerable: false,
        writable: true,
      });
      scopeBackRules = [];
    } else {
      // Priority-gated scope: query the frozen snapshot for the requested closure level.
      let prio = 1;
      if (g.s instanceof Var) {
        prio = 1; // do not bind
      } else {
        const p0 = __logNaturalPriorityFromTerm(g.s);
        if (p0 === null) return [];
        prio = p0;
      }

      const snap = facts.__scopedSnapshot || null;
      const lvl = (facts && typeof facts.__scopedClosureLevel === 'number' && facts.__scopedClosureLevel) || 0;
      if (!snap) return []; // DELAY until snapshot exists
      if (lvl < prio) return []; // DELAY until saturated closure prio exists
      scopeFacts = snap;
    }

    // Empty formula is always included, so it is never "not included" (but may be priority-gated above).
    if (g.o instanceof Literal && g.o.value === 'true') return [];
    if (!(g.o instanceof GraphTerm)) return [];

    const visited2 = [];
    const sols = proveGoals(
      __prepareQuotedPatternTriples(goal.o, subst, varGen),
      __cloneSubst(subst),
      scopeFacts,
      scopeBackRules,
      depth + 1,
      visited2,
      varGen,
      1,
    );
    return sols.length ? [] : [__cloneSubst(subst)];
  }

  // log:trace
  // Schema: $s? log:trace $o?
  // Side-effecting debug output (to stderr). Always succeeds once.
  // to mimic EYE's fm(...) formatting branch.
  if (pv === LOG_NS + 'trace') {
    const pref = trace.getTracePrefixes() || PrefixEnv.newDefault();

    const xStr = termToN3(g.s, pref);
    const yStr = termToN3(g.o, pref);

    trace.writeTraceLine(`${xStr} TRACE ${yStr}`);
    return [__cloneSubst(subst)];
  }

  // log:outputString
  // Schema: $s+ log:outputString $o+
  // Side-effecting output directive. As a builtin goal, we simply succeed
  // when both sides are bound and the object is a string literal.
  // Actual rendering is handled after reasoning, if any log:outputString facts exist.
  if (pv === LOG_NS + 'outputString') {
    // Require subject to be bound (not a variable) and object to be a concrete string literal.
    if (g.s instanceof Var) return [];
    if (g.o instanceof Var) return [];
    const s = termToJsString(g.o);
    if (s === null) return [];
    return [__cloneSubst(subst)];
  }

  // log:collectAllIn (scoped)
  if (pv === LOG_NS + 'collectAllIn') {
    if (!(g.s instanceof ListTerm) || g.s.elems.length !== 3) return [];
    const [valueTempl, clauseTerm, listTerm] = g.s.elems;
    if (!(clauseTerm instanceof GraphTerm)) return [];

    // Priority / closure semantics:
    //   - object = GraphTerm: explicit scope, run immediately (no closure gating)
    //   - object = positive integer literal N (>= 1): delay until saturated closure level >= N
    //   - object = Var: treat as priority 1 (do not bind)
    //   - any other object: backward-compatible default priority 1

    const outSubst = __cloneSubst(subst);
    let scopeFacts = null;
    let scopeBackRules = backRules;

    if (g.o instanceof GraphTerm) {
      scopeFacts = g.o.triples.slice();
      ensureFactIndexes(scopeFacts);
      Object.defineProperty(scopeFacts, '__scopedSnapshot', {
        value: scopeFacts,
        enumerable: false,
        writable: true,
      });
      const lvlHere = facts && typeof facts.__scopedClosureLevel === 'number' ? facts.__scopedClosureLevel : 0;
      Object.defineProperty(scopeFacts, '__scopedClosureLevel', {
        value: lvlHere,
        enumerable: false,
        writable: true,
      });
      scopeBackRules = [];
    } else {
      let prio = 1;
      if (g.o instanceof Var) {
        // Unbound var: behave as priority 1 (do not bind)
        prio = 1;
      } else {
        const p0 = __logNaturalPriorityFromTerm(g.o);
        if (p0 !== null) prio = p0;
      }

      const snap = facts.__scopedSnapshot || null;
      const lvl = (facts && typeof facts.__scopedClosureLevel === 'number' && facts.__scopedClosureLevel) || 0;
      if (!snap) return []; // DELAY until snapshot exists
      if (lvl < prio) return []; // DELAY until saturated closure prio exists
      scopeFacts = snap;
    }

    // If sols is a blank node succeed without collecting/binding.
    if (listTerm instanceof Blank) {
      return [outSubst];
    }

    const visited2 = [];
    const rawClauseTerm = goal.s instanceof ListTerm ? goal.s.elems[1] : clauseTerm;
    const clauseGoals =
      rawClauseTerm instanceof GraphTerm
        ? __prepareQuotedPatternTriples(rawClauseTerm, subst, varGen)
        : __prepareQuotedPatternTriples(clauseTerm, subst, varGen);
    const sols = proveGoals(clauseGoals, __emptySubst(), scopeFacts, scopeBackRules, depth + 1, visited2, varGen);

    const collected = sols.map((sBody) => applySubstTerm(valueTempl, sBody));
    const collectedList = new ListTerm(collected);

    const s2 = unifyTerm(listTerm, collectedList, outSubst);
    return s2 ? [s2] : [];
  }

  // log:forAllIn (scoped)
  if (pv === LOG_NS + 'forAllIn') {
    if (!(g.s instanceof ListTerm) || g.s.elems.length !== 2) return [];
    const [whereClause, thenClause] = g.s.elems;
    if (!(whereClause instanceof GraphTerm) || !(thenClause instanceof GraphTerm)) return [];

    // See log:collectAllIn above for the priority / closure semantics.

    const outSubst = __cloneSubst(subst);
    let scopeFacts = null;
    let scopeBackRules = backRules;

    if (g.o instanceof GraphTerm) {
      scopeFacts = g.o.triples.slice();
      ensureFactIndexes(scopeFacts);
      Object.defineProperty(scopeFacts, '__scopedSnapshot', {
        value: scopeFacts,
        enumerable: false,
        writable: true,
      });
      const lvlHere = facts && typeof facts.__scopedClosureLevel === 'number' ? facts.__scopedClosureLevel : 0;
      Object.defineProperty(scopeFacts, '__scopedClosureLevel', {
        value: lvlHere,
        enumerable: false,
        writable: true,
      });
      scopeBackRules = [];
    } else {
      let prio = 1;
      if (g.o instanceof Var) {
        // Unbound var: behave as priority 1 (do not bind)
        prio = 1;
      } else {
        const p0 = __logNaturalPriorityFromTerm(g.o);
        if (p0 !== null) prio = p0;
      }

      const snap = facts.__scopedSnapshot || null;
      const lvl = (facts && typeof facts.__scopedClosureLevel === 'number' && facts.__scopedClosureLevel) || 0;
      if (!snap) return []; // DELAY until snapshot exists
      if (lvl < prio) return []; // DELAY until saturated closure prio exists
      scopeFacts = snap;
    }

    const rawWhereClause = goal.s instanceof ListTerm ? goal.s.elems[0] : whereClause;
    const rawThenClause = goal.s instanceof ListTerm ? goal.s.elems[1] : thenClause;
    const whereGoals =
      rawWhereClause instanceof GraphTerm
        ? __prepareQuotedPatternTriples(rawWhereClause, subst, varGen)
        : __prepareQuotedPatternTriples(whereClause, subst, varGen);
    const thenGoals =
      rawThenClause instanceof GraphTerm
        ? __prepareQuotedPatternTriples(rawThenClause, subst, varGen)
        : __prepareQuotedPatternTriples(thenClause, subst, varGen);

    const visited1 = [];
    const sols1 = proveGoals(whereGoals, __emptySubst(), scopeFacts, scopeBackRules, depth + 1, visited1, varGen);

    for (const s1 of sols1) {
      const visited2 = [];
      const sols2 = proveGoals(thenGoals, s1, scopeFacts, scopeBackRules, depth + 1, visited2, varGen);
      if (!sols2.length) return [];
    }
    return [outSubst];
  }

  // log:skolem
  if (pv === LOG_NS + 'skolem') {
    // Subject must be ground; commonly a list, but we allow any ground term.
    if (!isGroundTerm(g.s)) return [];
    if (typeof skolemIriFromGroundTerm !== 'function') return [];

    const iri = skolemIriFromGroundTerm(g.s);
    const s2 = unifyTerm(goal.o, iri, subst);
    return s2 !== null ? [s2] : [];
  }

  // log:uri
  // log:uri
  if (pv === LOG_NS + 'uri') {
    // Direction 1: subject is an IRI -> object is its string representation
    if (g.s instanceof Iri) {
      const uriStr = g.s.value; // raw IRI string
      const lit = makeStringLiteral(uriStr); // "..."
      const s2 = unifyTerm(goal.o, lit, subst);
      return s2 !== null ? [s2] : [];
    }

    // Direction 2: object is a string literal -> subject is the corresponding IRI
    if (g.o instanceof Literal) {
      const uriStr = termToJsString(g.o); // JS string from the literal
      if (uriStr === null) return [];

      // Reject strings that cannot be safely serialized as <...> in Turtle/N3.
      // Turtle IRIREF forbids control/space and these characters: < > " { } | ^ ` \
      // (and eyeling also prints IRIs starting with "_:" as blank-node labels)
      if (uriStr.startsWith('_:') || /[\u0000-\u0020<>"{}|^`\\]/.test(uriStr)) {
        return [];
      }

      const iri = internIri(uriStr);
      const s2 = unifyTerm(goal.s, iri, subst);
      return s2 !== null ? [s2] : [];
    }

    const sOk = g.s instanceof Var || g.s instanceof Blank || g.s instanceof Iri;
    const oOk = g.o instanceof Var || g.o instanceof Blank || g.o instanceof Literal;
    if (!sOk || !oOk) return [];
    return [__cloneSubst(subst)];
  }

  // -----------------------------------------------------------------
  // 4.6 string: builtins
  // -----------------------------------------------------------------

  // string:concatenation
  if (pv === STRING_NS + 'concatenation') {
    if (!(g.s instanceof ListTerm)) return [];
    const parts = [];
    for (const t of g.s.elems) {
      const sStr = termToJsString(t);
      if (sStr === null) return [];
      parts.push(sStr);
    }
    const lit = makeStringLiteral(parts.join(''));

    if (g.o instanceof Var) {
      const s2 = __cloneSubst(subst);
      s2[g.o.name] = lit;
      return [s2];
    }
    const s2 = unifyTerm(g.o, lit, subst);
    return s2 !== null ? [s2] : [];
  }

  // string:contains
  if (pv === STRING_NS + 'contains') {
    const sStr = termToJsString(g.s);
    const oStr = termToJsString(g.o);
    if (sStr === null || oStr === null) return [];
    return sStr.includes(oStr) ? [__cloneSubst(subst)] : [];
  }

  // string:containsIgnoringCase
  if (pv === STRING_NS + 'containsIgnoringCase') {
    const sStr = termToJsString(g.s);
    const oStr = termToJsString(g.o);
    if (sStr === null || oStr === null) return [];
    return sStr.toLowerCase().includes(oStr.toLowerCase()) ? [__cloneSubst(subst)] : [];
  }

  // string:endsWith
  if (pv === STRING_NS + 'endsWith') {
    const sStr = termToJsString(g.s);
    const oStr = termToJsString(g.o);
    if (sStr === null || oStr === null) return [];
    return sStr.endsWith(oStr) ? [__cloneSubst(subst)] : [];
  }

  // string:equalIgnoringCase
  if (pv === STRING_NS + 'equalIgnoringCase') {
    const sStr = termToJsString(g.s);
    const oStr = termToJsString(g.o);
    if (sStr === null || oStr === null) return [];
    return sStr.toLowerCase() === oStr.toLowerCase() ? [__cloneSubst(subst)] : [];
  }

  // string:format
  // Supports a small printf/sprintf subset: %% , %s, %d/%i/%u, %f/%F,
  // %e/%E, %g/%G, %c plus width/precision and - / 0 flags.
  // The format string itself must be string-castable. %s accepts any bound
  // non-variable term: plain strings/IRIs keep their direct string value;
  // other bound terms fall back to N3 rendering. Numeric directives require
  // numerically parseable literals and otherwise make the builtin fail.
  if (pv === STRING_NS + 'format') {
    if (!(g.s instanceof ListTerm) || g.s.elems.length < 1) return [];
    const fmtStr = termToJsString(g.s.elems[0]);
    if (fmtStr === null) return [];

    const formatted = simpleStringFormat(fmtStr, g.s.elems.slice(1));
    if (formatted === null) return []; // unsupported format specifier(s)

    const lit = makeStringLiteral(formatted);
    if (g.o instanceof Var) {
      const s2 = __cloneSubst(subst);
      s2[g.o.name] = lit;
      return [s2];
    }
    const s2 = unifyTerm(g.o, lit, subst);
    return s2 !== null ? [s2] : [];
  }

  // string:greaterThan
  if (pv === STRING_NS + 'greaterThan') {
    const sStr = termToJsString(g.s);
    const oStr = termToJsString(g.o);
    if (sStr === null || oStr === null) return [];
    return sStr > oStr ? [__cloneSubst(subst)] : [];
  }

  // string:lessThan
  if (pv === STRING_NS + 'lessThan') {
    const sStr = termToJsString(g.s);
    const oStr = termToJsString(g.o);
    if (sStr === null || oStr === null) return [];
    return sStr < oStr ? [__cloneSubst(subst)] : [];
  }

  // string:matches
  if (pv === STRING_NS + 'matches') {
    const sStr = termToJsString(g.s);
    const pattern = termToJsString(g.o);
    if (sStr === null || pattern === null) return [];
    const re = compileSwapRegex(pattern, '');
    if (!re) return [];
    return re.test(sStr) ? [__cloneSubst(subst)] : [];
  }

  // string:notEqualIgnoringCase
  if (pv === STRING_NS + 'notEqualIgnoringCase') {
    const sStr = termToJsString(g.s);
    const oStr = termToJsString(g.o);
    if (sStr === null || oStr === null) return [];
    return sStr.toLowerCase() !== oStr.toLowerCase() ? [__cloneSubst(subst)] : [];
  }

  // string:notGreaterThan  (≤ in Unicode code order)
  if (pv === STRING_NS + 'notGreaterThan') {
    const sStr = termToJsString(g.s);
    const oStr = termToJsString(g.o);
    if (sStr === null || oStr === null) return [];
    return sStr <= oStr ? [__cloneSubst(subst)] : [];
  }

  // string:notLessThan  (≥ in Unicode code order)
  if (pv === STRING_NS + 'notLessThan') {
    const sStr = termToJsString(g.s);
    const oStr = termToJsString(g.o);
    if (sStr === null || oStr === null) return [];
    return sStr >= oStr ? [__cloneSubst(subst)] : [];
  }

  // string:notMatches
  if (pv === STRING_NS + 'notMatches') {
    const sStr = termToJsString(g.s);
    const pattern = termToJsString(g.o);
    if (sStr === null || pattern === null) return [];
    const re = compileSwapRegex(pattern, '');
    if (!re) return [];
    return re.test(sStr) ? [] : [__cloneSubst(subst)];
  }

  // string:replace
  if (pv === STRING_NS + 'replace') {
    if (!(g.s instanceof ListTerm) || g.s.elems.length !== 3) return [];
    const dataStr = termToJsString(g.s.elems[0]);
    const searchStr = termToJsString(g.s.elems[1]);
    const replStr = termToJsString(g.s.elems[2]);
    if (dataStr === null || searchStr === null || replStr === null) return [];

    const re = compileSwapRegex(searchStr, 'g');
    if (!re) return [];

    const outStr = dataStr.replace(re, (...args) => {
      const captureEnd = args.length - (typeof args.at(-1) === 'object' ? 3 : 2);
      const captures = args.slice(0, Math.max(1, captureEnd));
      return expandSwapRegexReplacement(replStr, captures);
    });
    const lit = makeStringLiteral(outStr);

    if (g.o instanceof Var) {
      const s2 = __cloneSubst(subst);
      s2[g.o.name] = lit;
      return [s2];
    }
    const s2 = unifyTerm(g.o, lit, subst);
    return s2 !== null ? [s2] : [];
  }

  // string:scrape
  if (pv === STRING_NS + 'scrape') {
    if (!(g.s instanceof ListTerm) || g.s.elems.length !== 2) return [];
    const dataStr = termToJsString(g.s.elems[0]);
    const pattern = termToJsString(g.s.elems[1]);
    if (dataStr === null || pattern === null) return [];

    const re = compileSwapRegex(pattern, '');
    if (!re) return [];

    const m = re.exec(dataStr);
    // Spec says “exactly 1 group”; we just use the first capturing group if present.
    if (!m || m.length < 2) return [];
    const group = m[1];
    const lit = makeStringLiteral(group);

    if (g.o instanceof Var) {
      const s2 = __cloneSubst(subst);
      s2[g.o.name] = lit;
      return [s2];
    }
    const s2 = unifyTerm(g.o, lit, subst);
    return s2 !== null ? [s2] : [];
  }

  // string:startsWith
  if (pv === STRING_NS + 'startsWith') {
    const sStr = termToJsString(g.s);
    const oStr = termToJsString(g.o);
    if (sStr === null || oStr === null) return [];
    return sStr.startsWith(oStr) ? [__cloneSubst(subst)] : [];
  }

  // -----------------------------------------------------------------
  // 4.6.1 extended string: builtins (Eyeling extensions)
  // -----------------------------------------------------------------

  // string:length
  // Schema: $s+ string:length $o?
  // $o is an integer literal (untyped numeric token).
  if (pv === STRING_NS + 'length') {
    const sStr = termToJsString(g.s);
    if (sStr === null) return [];
    const lit = internLiteral(String(sStr.length));
    if (g.o instanceof Var) {
      const s2 = __cloneSubst(subst);
      s2[g.o.name] = lit;
      return [s2];
    }
    const s2 = unifyTerm(g.o, lit, subst);
    return s2 !== null ? [s2] : [];
  }

  // string:charAt
  // Schema: ( $str $idx ) string:charAt $ch
  // $ch is a (possibly empty) string literal.
  if (pv === STRING_NS + 'charAt') {
    if (!(g.s instanceof ListTerm) || g.s.elems.length !== 2) return [];
    const sStr = termToJsString(g.s.elems[0]);
    const idxNum = parseNum(g.s.elems[1]);
    if (sStr === null || idxNum === null) return [];
    const idx = Math.trunc(idxNum);
    const ch = idx < 0 || idx >= sStr.length ? '' : sStr.charAt(idx);
    const lit = makeStringLiteral(ch);
    if (g.o instanceof Var) {
      const s2 = __cloneSubst(subst);
      s2[g.o.name] = lit;
      return [s2];
    }
    const s2 = unifyTerm(g.o, lit, subst);
    return s2 !== null ? [s2] : [];
  }

  // string:setCharAt
  // Schema: ( $str $idx $ch ) string:setCharAt $out
  // If idx out of range, returns the original string.
  if (pv === STRING_NS + 'setCharAt') {
    if (!(g.s instanceof ListTerm) || g.s.elems.length !== 3) return [];
    const sStr = termToJsString(g.s.elems[0]);
    const idxNum = parseNum(g.s.elems[1]);
    const chStr = termToJsString(g.s.elems[2]);
    if (sStr === null || idxNum === null || chStr === null) return [];
    const idx = Math.trunc(idxNum);
    const rep = chStr.length ? chStr[0] : '';
    let out = sStr;
    if (idx >= 0 && idx < sStr.length) out = sStr.slice(0, idx) + rep + sStr.slice(idx + 1);
    const lit = makeStringLiteral(out);
    if (g.o instanceof Var) {
      const s2 = __cloneSubst(subst);
      s2[g.o.name] = lit;
      return [s2];
    }
    const s2 = unifyTerm(g.o, lit, subst);
    return s2 !== null ? [s2] : [];
  }

  // Unknown builtin
  return [];
}

function isBuiltinPred(p) {
  if (!(p instanceof Iri)) return false;
  const v = p.value;

  // Super restricted mode: only treat => / <= as builtins.
  // Everything else should be handled as ordinary predicates (and thus must be
  // provided explicitly as facts/rules, without builtin evaluation).
  if (typeof getSuperRestrictedMode === 'function' && getSuperRestrictedMode()) {
    return v === LOG_NS + 'implies' || v === LOG_NS + 'impliedBy';
  }

  // log:nameOf is the ordinary fact predicate used by the RDF/TriG
  // compatibility layer for named graph blocks. It must remain matchable
  // against extensional facts instead of being swallowed as an unimplemented
  // log:* builtin.
  if (v === LOG_NS + 'nameOf') return false;

  // Treat RDF Collections as list-term builtins too.
  if (v === RDF_NS + 'first' || v === RDF_NS + 'rest') {
    return true;
  }

  if (__customBuiltinHandlers.has(v)) return true;
  if (v === OWL_NS + 'sameAs') return true;

  return (
    v.startsWith(CRYPTO_NS) ||
    v.startsWith(MATH_NS) ||
    v.startsWith(LOG_NS) ||
    v.startsWith(STRING_NS) ||
    v.startsWith(DT_NS) ||
    v.startsWith(TIME_NS) ||
    v.startsWith(LIST_NS)
  );
}

// ===========================================================================
// Backward proof (SLD-style)
// ===========================================================================

// Standardize variables inside an arbitrary term (including quoted formulas)
// to fresh names, to avoid variable capture when a builtin returns a formula.
//
// This is similar to standardizeRule(), but operates on a single term.
function standardizeTermApart(term, gen) {
  // Optimization: reuse Var objects for each standardized variable within a
  // single standardization pass. This substantially reduces allocations in
  // recursive backward chaining.
  function renameTerm(t, vmapName, vmapVar, genArr) {
    if (t instanceof Var) {
      if (!Object.prototype.hasOwnProperty.call(vmapVar, t.name)) {
        const name = `__n3_${genArr[0]}`;
        genArr[0] += 1;
        vmapName[t.name] = name;
        vmapVar[t.name] = new Var(name);
      }
      return vmapVar[t.name];
    }
    if (t instanceof ListTerm) {
      let changed = false;
      const elems2 = t.elems.map((e) => {
        const e2 = renameTerm(e, vmapName, vmapVar, genArr);
        if (e2 !== e) changed = true;
        return e2;
      });
      return changed ? new ListTerm(elems2) : t;
    }
    if (t instanceof OpenListTerm) {
      let changed = false;
      const newXs = t.prefix.map((e) => {
        const e2 = renameTerm(e, vmapName, vmapVar, genArr);
        if (e2 !== e) changed = true;
        return e2;
      });
      if (!Object.prototype.hasOwnProperty.call(vmapName, t.tailVar)) {
        const name = `__n3_${genArr[0]}`;
        genArr[0] += 1;
        vmapName[t.tailVar] = name;
        vmapVar[t.tailVar] = new Var(name);
      }
      const newTail = vmapName[t.tailVar];
      if (newTail !== t.tailVar) changed = true;
      return changed ? new OpenListTerm(newXs, newTail) : t;
    }
    if (t instanceof GraphTerm) {
      let changed = false;
      const triples2 = t.triples.map((tr) => {
        const s2 = renameTerm(tr.s, vmapName, vmapVar, genArr);
        const p2 = renameTerm(tr.p, vmapName, vmapVar, genArr);
        const o2 = renameTerm(tr.o, vmapName, vmapVar, genArr);
        if (s2 !== tr.s || p2 !== tr.p || o2 !== tr.o) changed = true;
        return s2 === tr.s && p2 === tr.p && o2 === tr.o ? tr : new Triple(s2, p2, o2);
      });
      return changed ? copyQuotedGraphMetadata(t, new GraphTerm(triples2)) : t;
    }
    return t;
  }

  const vmapName = {};
  const vmapVar = {};
  return renameTerm(term, vmapName, vmapVar, gen);
}

function standardizeRule(rule, gen) {
  // Optimization: reuse Var objects for each standardized variable within a
  // single standardization pass.
  function renameTerm(t, vmapName, vmapVar, genArr) {
    if (t instanceof Var) {
      if (!Object.prototype.hasOwnProperty.call(vmapVar, t.name)) {
        const name = `${t.name}__${genArr[0]}`;
        genArr[0] += 1;
        vmapName[t.name] = name;
        vmapVar[t.name] = new Var(name);
      }
      return vmapVar[t.name];
    }
    if (t instanceof ListTerm) {
      let changed = false;
      const elems2 = t.elems.map((e) => {
        const e2 = renameTerm(e, vmapName, vmapVar, genArr);
        if (e2 !== e) changed = true;
        return e2;
      });
      return changed ? new ListTerm(elems2) : t;
    }
    if (t instanceof OpenListTerm) {
      let changed = false;
      const newXs = t.prefix.map((e) => {
        const e2 = renameTerm(e, vmapName, vmapVar, genArr);
        if (e2 !== e) changed = true;
        return e2;
      });
      if (!Object.prototype.hasOwnProperty.call(vmapName, t.tailVar)) {
        const name = `${t.tailVar}__${genArr[0]}`;
        genArr[0] += 1;
        vmapName[t.tailVar] = name;
        vmapVar[t.tailVar] = new Var(name);
      }
      const newTail = vmapName[t.tailVar];
      if (newTail !== t.tailVar) changed = true;
      return changed ? new OpenListTerm(newXs, newTail) : t;
    }
    if (t instanceof GraphTerm) {
      let changed = false;
      const triples2 = t.triples.map((tr) => {
        const s2 = renameTerm(tr.s, vmapName, vmapVar, genArr);
        const p2 = renameTerm(tr.p, vmapName, vmapVar, genArr);
        const o2 = renameTerm(tr.o, vmapName, vmapVar, genArr);
        if (s2 !== tr.s || p2 !== tr.p || o2 !== tr.o) changed = true;
        return s2 === tr.s && p2 === tr.p && o2 === tr.o ? tr : new Triple(s2, p2, o2);
      });
      return changed ? copyQuotedGraphMetadata(t, new GraphTerm(triples2)) : t;
    }
    return t;
  }

  const vmapName2 = {};
  const vmapVar2 = {};
  const premise = rule.premise.map((tr) => {
    const s2 = renameTerm(tr.s, vmapName2, vmapVar2, gen);
    const p2 = renameTerm(tr.p, vmapName2, vmapVar2, gen);
    const o2 = renameTerm(tr.o, vmapName2, vmapVar2, gen);
    return s2 === tr.s && p2 === tr.p && o2 === tr.o ? tr : new Triple(s2, p2, o2);
  });
  const conclusion = rule.conclusion.map((tr) => {
    const s2 = renameTerm(tr.s, vmapName2, vmapVar2, gen);
    const p2 = renameTerm(tr.p, vmapName2, vmapVar2, gen);
    const o2 = renameTerm(tr.o, vmapName2, vmapVar2, gen);
    return s2 === tr.s && p2 === tr.p && o2 === tr.o ? tr : new Triple(s2, p2, o2);
  });
  return new Rule(premise, conclusion, rule.isForward, rule.isFuse, rule.headBlankLabels);
}

function triplesEqual(a, b) {
  return termsEqual(a.s, b.s) && termsEqual(a.p, b.p) && termsEqual(a.o, b.o);
}

function listHasTriple(list, tr) {
  return list.some((t) => triplesEqual(t, tr));
}

module.exports = {
  makeBuiltins,
  registerBuiltin,
  unregisterBuiltin,
  registerBuiltinModule,
  loadBuiltinModule,
  listBuiltinIris,
  __testBuildBuiltinApi: __buildBuiltinRegistrationApi,
  // shared helpers used by engine/explain
  parseBooleanLiteralInfo,
  parseNumericLiteralInfo,
  // numeric helpers used by engine unification / equality
  parseXsdDecimalToBigIntScale,
  pow10n,
  normalizeLiteralForFastKey,
  literalsEquivalentAsXsdString,
  termToJsString,
  termToJsStringDecoded,
  materializeRdfLists,
  // used by backward chaining
  standardizeRule,
  standardizeTermApart,
  listHasTriple,
};

  };
  __modules["lib/check-proof.js"] = function(require, module, exports){
// Proof checking for Notation3 proof documents.
//
// A proof document says what was concluded and why. Checking it means
// re-performing every inference it records against the program it claims to
// come from. The specification is eyeron's `docs/proof-checking.md`, and
// this is its Notation3 reading; eyeron's `src/proof/` is the reference
// implementation the same document specifies.
//
// A checker does not reason. It never searches for a derivation the writer
// failed to record, and it never runs the reasoner; it only verifies what
// is written. Four conditions decide validity:
//
//   C1 Resolution     -- every use resolves to a step's conclusion, of
//                        which it is an instance, or to a statement the
//                        source gives.
//   C2 Well-founded   -- no conclusion is used by its own derivation.
//   C3 Justification  -- every step carries exactly one known justification,
//                        and a checked one re-performs.
//   C4 Coverage       -- every claim has a step or is given.
//
// `builtin` steps whose value is not a function of their own triple are
// *trusted*, not checked: re-deciding them would mean consulting the clock,
// the network or the rest of the fact set, which is what a checker must not
// do. They are reported so a reader knows what the check rests on.
'use strict';

const { Blank, GraphTerm, Iri, ListTerm, PrefixEnv, Var } = require('./prelude');
const { termToN3 } = require('./printing');
const { parseN3Text } = require('./multisource');

const PE = 'https://eyereasoner.github.io/pe#';

// Built-ins whose value is not a function of the triple they appear in, so
// re-evaluating them cannot confirm anything. Each reads something outside
// the proof: the clock, the process, the network, or the fact set.
const IMPURE_BUILTINS = new Set([
  'http://www.w3.org/2000/10/swap/time#localTime',
  'http://www.w3.org/2000/10/swap/time#currentTime',
  'http://www.w3.org/2000/10/swap/time#gmTime',
  'http://www.w3.org/2000/10/swap/log#content',
  'http://www.w3.org/2000/10/swap/log#semantics',
  'http://www.w3.org/2000/10/swap/log#semanticsOrError',
  'http://www.w3.org/2000/10/swap/math#random',
  'http://www.w3.org/2000/10/swap/log#collectAllIn',
  'http://www.w3.org/2000/10/swap/log#forAllIn',
  'http://www.w3.org/2000/10/swap/log#includes',
  'http://www.w3.org/2000/10/swap/log#notIncludes',
  'http://www.w3.org/2000/10/swap/log#conclusion',
  'http://www.w3.org/2000/10/swap/log#conjunction',
  'http://www.w3.org/2000/10/swap/list#map',
]);

const CHECKED_KINDS = new Set(['rule', 'fact', 'builtin']);
const TRUSTED_KINDS = new Set(['absent', 'collected']);

const BARE = new PrefixEnv();

function key(term) {
  return termToN3(term, BARE);
}

function tripleKey(t) {
  return `${key(t.s)}\t${key(t.p)}\t${key(t.o)}`;
}

// A `pe:var` name is a plain string literal; its lexical form carries the
// quotes, which are not part of the variable's name.
function plainString(term) {
  const raw = term && typeof term.value === 'string' ? term.value : String(term);
  const quoted = /^"((?:[^"\\]|\\.)*)"(?:\^\^.*|@.*)?$/.exec(raw);
  return quoted ? quoted[1] : raw;
}

function peLocalName(term) {
  return term instanceof Iri && term.value.startsWith(PE) ? term.value.slice(PE.length) : null;
}

// One-way matching of a rule's pattern against a recorded statement. Only
// the pattern's variables bind: the step may not instantiate itself to meet
// the rule halfway. A blank node in a rule head is an existential, which the
// engine skolemizes, so it binds too -- under a name that cannot collide
// with a variable's.
function matchTerm(pattern, target, bindings) {
  let name = null;
  if (pattern instanceof Var) name = pattern.name;
  else if (pattern instanceof Blank) name = `_:${pattern.label}`;
  if (name != null) {
    if (Object.prototype.hasOwnProperty.call(bindings, name)) return key(bindings[name]) === key(target);
    bindings[name] = target;
    return true;
  }
  if (pattern instanceof ListTerm && target instanceof ListTerm) {
    return pattern.elems.length === target.elems.length
      && pattern.elems.every((item, index) => matchTerm(item, target.elems[index], bindings));
  }
  if (pattern instanceof GraphTerm && target instanceof GraphTerm) {
    return pattern.triples.length === target.triples.length
      && pattern.triples.every((t, index) => matchTriple(t, target.triples[index], bindings));
  }
  return key(pattern) === key(target);
}

function matchTriple(pattern, target, bindings) {
  return matchTerm(pattern.s, target.s, bindings)
    && matchTerm(pattern.p, target.p, bindings)
    && matchTerm(pattern.o, target.o, bindings);
}

// The document, read as the abstract model: the claims its plain triples
// make, and the steps its quoted-formula subjects record.
//
// A step is a top-level triple whose subject is a quoted conclusion and
// whose predicate is proof vocabulary. Everything else at the top level is
// a claim -- which is the same division the SPARQL-RL and Prolog documents
// make, in their own syntaxes.
function readProofDocument(proofText, label = '<proof>') {
  const doc = parseN3Text(proofText, { label, sourceLocations: false });
  const byConclusion = new Map();
  const steps = [];
  const claims = [];

  for (const triple of doc.triples) {
    const local = peLocalName(triple.p);
    if (local == null) {
      if (!(triple.s instanceof GraphTerm)) claims.push(triple);
      continue;
    }
    if (!(triple.s instanceof GraphTerm) || triple.s.triples.length !== 1) continue;
    const conclusion = triple.s.triples[0];
    const id = tripleKey(conclusion);
    let step = byConclusion.get(id);
    if (!step) {
      step = { conclusion, kind: null, rule: null, carried: null, bindings: [], uses: [], detail: null };
      byConclusion.set(id, step);
      steps.push(step);
    }
    if (local === 'binding') {
      const item = doc.triples.filter((t) => key(t.s) === key(triple.o));
      const name = item.find((t) => peLocalName(t.p) === 'var');
      const value = item.find((t) => peLocalName(t.p) === 'value');
      if (name && value) step.bindings.push({ name: plainString(name.o), value: value.o });
      continue;
    }
    if (local === 'uses') {
      if (triple.o instanceof GraphTerm && triple.o.triples.length === 1) step.uses.push(triple.o.triples[0]);
      continue;
    }
    // Anything else in the proof namespace is the step's one justification.
    if (step.kind != null) {
      step.detail = `carries more than one justification: ${step.kind} and ${local}`;
      continue;
    }
    step.kind = local;
    if (local === 'rule') {
      const carried = carriedRule(triple.o);
      if (carried) step.carried = carried;
      else step.rule = Number(triple.o.value ?? triple.o);
    }
    if (local === 'builtin') step.builtin = triple.o;
    if (local === 'fact') step.source = triple.o;
  }

  // A `pe:binding` blank node's own triples are bookkeeping, not claims.
  const bindingNodes = new Set();
  for (const triple of doc.triples) {
    if (peLocalName(triple.p) === 'binding') bindingNodes.add(key(triple.o));
  }
  return {
    steps,
    byConclusion,
    claims: claims.filter((t) => !bindingNodes.has(key(t.s))),
  };
}

// A rule the engine generated while reasoning is in no document, so the
// step carries the rule itself rather than a number into a list the reader
// cannot reproduce.
function carriedRule(term) {
  if (!(term instanceof GraphTerm) || term.triples.length !== 1) return null;
  const statement = term.triples[0];
  const implies = statement.p instanceof Iri && statement.p.value === 'http://www.w3.org/2000/10/swap/log#implies';
  const impliedBy = statement.p instanceof Iri && statement.p.value === 'http://www.w3.org/2000/10/swap/log#impliedBy';
  if (!implies && !impliedBy) return null;
  const left = statement.s instanceof GraphTerm ? statement.s.triples : null;
  const right = statement.o instanceof GraphTerm ? statement.o.triples : null;
  if (!left || !right) return null;
  return implies
    ? { premise: left, conclusion: right, statement }
    : { premise: right, conclusion: left, statement };
}

// The program's rules, numbered the way a proof cites them: the same order
// `renderProofDocument` numbers them in, so `pe:rule N` means the same rule
// to the writer and to the reader.
function numberedRules(source) {
  const rules = (source.frules || []).concat(source.logQueryRules || [], source.brules || []);
  const ordered = rules.filter(Boolean).map((rule, index) => ({ rule, index }));
  ordered.sort((a, b) => {
    const ao = Number.isInteger(a.rule.__sourceOffset) ? a.rule.__sourceOffset : Infinity;
    const bo = Number.isInteger(b.rule.__sourceOffset) ? b.rule.__sourceOffset : Infinity;
    return ao - bo || a.index - b.index;
  });
  return ordered.map(({ rule }) => rule);
}

// C1 for a rule step: instantiate the cited rule under the bindings the step
// recorded and require it to yield exactly this conclusion from exactly
// these uses. The rule comes from the *source*, never from the document -- a
// proof cannot be made valid by restating the rule it used.
function checkRuleStep(step, rules) {
  let premise;
  let conclusion;
  let names;
  let cited;
  if (step.carried) {
    premise = step.carried.premise;
    conclusion = step.carried.conclusion;
    names = null;
    cited = 'the generated rule it carries';
  } else {
    if (!Number.isInteger(step.rule)) return 'cites no rule';
    const rule = rules[step.rule - 1];
    if (!rule) return `cites rule ${step.rule}, which the source does not have`;
    premise = rule.premise;
    conclusion = rule.conclusion;
    names = rule.__proofVarSourceNames || null;
    cited = `rule ${step.rule}`;
  }

  // The proof records a variable by its source name; the rule may know it by
  // an internal one.
  const internalOf = new Map();
  if (names) for (const [internal, sourceName] of Object.entries(names)) internalOf.set(sourceName, internal);

  // One environment across every premise and the conclusion, so a variable
  // the bindings did not mention is still forced to take one consistent
  // value.
  const bindings = {};
  for (const binding of step.bindings) bindings[internalOf.get(binding.name) ?? binding.name] = binding.value;

  if (premise.length !== step.uses.length) {
    return `uses ${step.uses.length} premise(s), but ${cited} has ${premise.length}`;
  }
  for (let i = 0; i < premise.length; i++) {
    if (!matchTriple(premise[i], step.uses[i], bindings)) {
      return `premise ${i + 1} is not what ${cited} requires`;
    }
  }
  const concluded = conclusion.some((candidate) => matchTriple(candidate, step.conclusion, { ...bindings }));
  if (!concluded) return `does not follow from ${cited}: it concludes none of what this step claims`;
  return null;
}

// C2: following what a step used never leads back to it. A proof that rested
// on itself would prove anything.
function checkWellFounded(steps, byConclusion, failures) {
  const OPEN = 1;
  const DONE = 2;
  const state = new Map();
  const edgesOf = (step) => step.uses.map((use) => byConclusion.get(tripleKey(use))).filter(Boolean);

  for (const start of steps) {
    if (state.get(start)) continue;
    state.set(start, OPEN);
    const stack = [{ step: start, edges: null, index: 0 }];
    while (stack.length) {
      const frame = stack[stack.length - 1];
      if (frame.edges == null) frame.edges = edgesOf(frame.step);
      if (frame.index >= frame.edges.length) {
        state.set(frame.step, DONE);
        stack.pop();
        continue;
      }
      const next = frame.edges[frame.index++];
      if (state.get(next) === DONE) continue;
      if (state.get(next) === OPEN) {
        failures.push({
          condition: 'C2',
          conclusion: tripleKey(next.conclusion),
          detail: 'is used, directly or indirectly, by its own derivation',
        });
        state.set(next, DONE);
        continue;
      }
      state.set(next, OPEN);
      stack.push({ step: next, edges: null, index: 0 });
    }
  }
}

// Check `proofText` against the program it claims to come from.
//
// `source` is the parsed program, read with `sourceLocations: true` so its
// rules carry the positions the proof's `pe:rule N` cites.
function checkProofDocument(source, proofText, options = {}) {
  const { steps, byConclusion, claims } = readProofDocument(proofText, options.label || '<proof>');
  const rules = numberedRules(source);
  const failures = [];
  const trusted = [];
  const counts = {};
  let verified = 0;

  const given = new Set((source.triples || []).map(tripleKey));
  // N3 reads a rule as data, so a rule written in the source is a statement
  // the document gives like any other.
  const givenRules = rules.filter((rule) => rule.__source);

  const resolves = (statement) => {
    if (byConclusion.has(tripleKey(statement))) return true;
    if (given.has(tripleKey(statement))) return true;
    // A given statement may carry variables, which N3 reads as universally
    // quantified: it gives every instance of itself.
    for (const triple of source.triples || []) {
      if (matchTriple(triple, statement, {})) return true;
    }
    return givenRules.some((rule) => matchTriple(ruleStatement(rule), statement, {}));
  };

  // C1: every use resolves.
  for (const step of steps) {
    for (const use of step.uses) {
      if (!resolves(use)) {
        failures.push({
          condition: 'C1',
          conclusion: tripleKey(step.conclusion),
          detail: `uses ${tripleKey(use)}, which is neither an instance of a step's conclusion nor given by the source`,
        });
      }
    }
  }

  // C2.
  checkWellFounded(steps, byConclusion, failures);

  // C3: every step carries exactly one known justification, and a checked
  // one re-performs.
  for (const step of steps) {
    counts[step.kind ?? '<none>'] = (counts[step.kind ?? '<none>'] ?? 0) + 1;
    if (step.detail) {
      failures.push({ condition: 'C3', conclusion: tripleKey(step.conclusion), detail: step.detail });
      continue;
    }
    if (step.kind == null) {
      failures.push({ condition: 'C3', conclusion: tripleKey(step.conclusion), detail: 'carries no justification' });
      continue;
    }
    if (step.kind === 'unproven') {
      failures.push({
        condition: 'C3',
        conclusion: tripleKey(step.conclusion),
        detail: 'is recorded as unproven: the engine could not justify it',
      });
      continue;
    }
    if (TRUSTED_KINDS.has(step.kind)) {
      trusted.push({ kind: step.kind, conclusion: tripleKey(step.conclusion) });
      continue;
    }
    if (!CHECKED_KINDS.has(step.kind)) {
      failures.push({ condition: 'C3', conclusion: tripleKey(step.conclusion), detail: `unknown justification pe:${step.kind}` });
      continue;
    }
    const outcome = checkStep(step, rules, given, givenRules, byConclusion);
    if (outcome.detail) failures.push({ condition: 'C3', conclusion: tripleKey(step.conclusion), detail: outcome.detail });
    else if (outcome.trusted) trusted.push({ kind: outcome.trusted, conclusion: tripleKey(step.conclusion) });
    else verified++;
  }

  // C4: every claim is accounted for.
  for (const claim of claims) {
    if (!resolves(claim)) {
      failures.push({
        condition: 'C4',
        conclusion: tripleKey(claim),
        detail: 'claimed, but no step concludes it and the source does not give it',
      });
    }
  }

  return { steps: steps.length, verified, trusted, failures, claims: claims.length, counts, valid: failures.length === 0 };
}

// The triple a rule *is*, which N3 can match like any other statement.
function ruleStatement(rule) {
  const LOG = 'http://www.w3.org/2000/10/swap/log#';
  const premise = new GraphTerm(rule.premise);
  const conclusion = new GraphTerm(rule.conclusion);
  return rule.isForward === false
    ? { s: conclusion, p: new Iri(`${LOG}impliedBy`), o: premise }
    : { s: premise, p: new Iri(`${LOG}implies`), o: conclusion };
}

function checkStep(step, rules, given, givenRules, byConclusion) {
  if (step.kind === 'rule') {
    // A carried rule has to be justified too, or a step could invent any
    // rule it liked: the proof must contain a step deriving it.
    if (step.carried && !derivesRule(step.carried.statement, byConclusion)) {
      return { detail: 'carries a generated rule that nothing in the proof derives' };
    }
    return { detail: checkRuleStep(step, rules) };
  }
  if (step.kind === 'fact') {
    if (given.has(tripleKey(step.conclusion))) return {};
    for (const rule of givenRules) {
      if (matchTriple(ruleStatement(rule), step.conclusion, {})) return {};
    }
    return { detail: 'is justified as a fact, but the source does not give it' };
  }
  // Every built-in here is recorded rather than re-decided: eyeling's
  // built-ins are evaluated by the reasoner, and re-running one would mean
  // running the reasoner, which is what a checker must not do.
  const name = step.builtin instanceof Iri ? step.builtin.value : null;
  if (name == null) return { detail: 'names no built-in' };
  return { trusted: IMPURE_BUILTINS.has(name) ? 'impure built-in' : 'builtin' };
}

// An empty rule side is written either way: `<= true` where the document
// says so, `<= {}` where the rule itself is printed. N3 reads both as the
// empty premise, so a comparison of rule statements has to as well.
function normalizeRuleSide(term) {
  const isTrue = term && term.constructor && term.constructor.name === 'Literal'
    && String(term.value) === 'true';
  return isTrue ? new GraphTerm([]) : term;
}

function normalizeRuleStatement(statement) {
  return { s: normalizeRuleSide(statement.s), p: statement.p, o: normalizeRuleSide(statement.o) };
}

// Is the rule a step carries itself something the proof derived? The rule is
// a statement like any other, so some step must conclude it.
function derivesRule(statement, byConclusion) {
  const wanted = normalizeRuleStatement(statement);
  if (byConclusion.has(tripleKey(wanted))) return true;
  for (const step of byConclusion.values()) {
    const candidate = normalizeRuleStatement(step.conclusion);
    if (candidate.p == null || key(candidate.p) !== key(wanted.p)) continue;
    if (matchTriple(candidate, wanted, {}) || matchTriple(wanted, candidate, {})) return true;
  }
  return false;
}

// The verdict line the specification requires.
function verdict(report) {
  if (!report.valid) return `invalid: ${report.failures.length} failure(s)`;
  if (report.trusted.length) return `checked with obligations: ${report.steps} steps, ${report.trusted.length} trusted`;
  return `checked: ${report.steps} steps`;
}

module.exports = { checkProofDocument, readProofDocument, matchTerm, matchTriple, verdict, IMPURE_BUILTINS };

  };
  __modules["lib/cli.js"] = function(require, module, exports){
/**
 * Eyeling Reasoner — cli
 *
 * CLI helpers: argument handling, user-facing errors, and convenient wrappers
 * around the core engine for command-line usage.
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL, fileURLToPath, URL } = require('node:url');
const { TextDecoder } = require('node:util');
const http = require('node:http');
const https = require('node:https');
const readline = require('node:readline');
const zlib = require('node:zlib');

const engine = require('./engine');
const deref = require('./deref');
const { PrefixEnv } = require('./prelude');
const { normalizeRdfCompatibility } = require('./lexer');
const { parseN3Text, mergeParsedDocuments } = require('./multisource');

function offsetToLineCol(text, offset) {
  const chars = Array.from(text);
  const n = Math.max(0, Math.min(typeof offset === 'number' ? offset : 0, chars.length));
  let line = 1;
  let col = 1;
  for (let i = 0; i < n; i++) {
    const c = chars[i];
    if (c === '\n') {
      line++;
      col = 1;
    } else if (c === '\r') {
      line++;
      col = 1;
      if (i + 1 < n && chars[i + 1] === '\n') i++; // swallow \n in CRLF
    } else {
      col++;
    }
  }
  return { line, col };
}

function formatN3SyntaxError(err, text, path) {
  const off = err && typeof err.offset === 'number' ? err.offset : null;
  const label = path ? String(path) : '<input>';
  if (off === null) {
    return `Syntax error in ${label}: ${err && err.message ? err.message : String(err)}`;
  }
  const { line, col } = offsetToLineCol(text, off);
  const lines = String(text).split(/\r\n|\n|\r/);
  const lineText = lines[line - 1] ?? '';
  const caret = ' '.repeat(Math.max(0, col - 1)) + '^';
  return `Syntax error in ${label}:${line}:${col}: ${err.message}\n${lineText}\n${caret}`;
}

// CLI entry point (invoked when eyeling.js is run directly)
function readTextFromStdinSync() {
  return fs.readFileSync(0, { encoding: 'utf8' });
}

function __isNetworkOrFileIri(s) {
  return typeof s === 'string' && /^(https?:|file:\/\/)/i.test(s);
}

function __isHttpSource(s) {
  return typeof s === 'string' && /^https?:/i.test(s);
}

function __sourceLabelToBaseIri(sourceLabel) {
  if (!sourceLabel || sourceLabel === '<stdin>') return '';
  if (__isNetworkOrFileIri(sourceLabel)) return deref.stripFragment(sourceLabel);
  return pathToFileURL(path.resolve(sourceLabel)).toString();
}

function __readInputSourceSync(sourceLabel) {
  if (sourceLabel === '<stdin>') return readTextFromStdinSync();

  if (__isNetworkOrFileIri(sourceLabel)) {
    const txt = deref.derefTextSync(sourceLabel);
    if (typeof txt !== 'string') throw new Error(`Failed to dereference ${sourceLabel}`);
    return txt;
  }

  return fs.readFileSync(sourceLabel, { encoding: 'utf8' });
}

function __httpFetchScriptBody({ prefixOnly = false } = {}) {
  return `
    const fs = require('fs');
    const http = require('http');
    const https = require('https');
    const zlib = require('zlib');
    const { URL } = require('url');
    const urlArg = process.argv[1];
    const outFile = process.argv[2] || '';
    const limit = Math.max(1, Number(process.argv[3] || 65536));
    const prefixOnly = ${prefixOnly ? 'true' : 'false'};
    const maxRedirects = 10;
    function requestUrl(u, redirects) {
      if (redirects > maxRedirects) { console.error('Too many redirects'); process.exit(3); }
      const parsed = new URL(u);
      const mod = parsed.protocol === 'https:' ? https : parsed.protocol === 'http:' ? http : null;
      if (!mod) { console.error('Unsupported protocol ' + parsed.protocol); process.exit(2); }
      const headers = {
        accept: 'text/n3, text/turtle, application/trig, application/n-triples, application/n-quads, text/plain;q=0.8, */*;q=0.01',
        'accept-encoding': 'identity',
        'user-agent': 'eyeling-rdf-message-stream'
      };
      if (prefixOnly) headers.range = 'bytes=0-' + String(limit - 1);
      const req = mod.request({
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || undefined,
        path: parsed.pathname + parsed.search,
        headers,
      }, (res) => {
        const sc = res.statusCode || 0;
        if (sc >= 300 && sc < 400 && res.headers && res.headers.location) {
          const next = new URL(res.headers.location, u).toString();
          res.resume();
          return requestUrl(next, redirects + 1);
        }
        if (sc < 200 || sc >= 300) {
          res.resume();
          console.error('HTTP status ' + sc);
          process.exit(4);
        }
        const enc = String((res.headers && res.headers['content-encoding']) || '').toLowerCase();
        let body = res;
        if (enc.includes('gzip')) body = res.pipe(zlib.createGunzip());
        else if (enc.includes('deflate')) body = res.pipe(zlib.createInflate());
        else if (enc.includes('br')) body = res.pipe(zlib.createBrotliDecompress());
        if (prefixOnly) {
          const chunks = [];
          let bytes = 0;
          let finished = false;
          function finish() {
            if (finished) return;
            finished = true;
            const buf = Buffer.concat(chunks, bytes).subarray(0, limit);
            process.stdout.write(buf.toString('utf8'));
            process.exit(0);
          }
          body.on('data', (chunk) => {
            if (finished) return;
            chunks.push(chunk);
            bytes += chunk.length;
            const text = Buffer.concat(chunks, bytes).toString('utf8');
            if (bytes >= limit || /^\\s*(?:@version|VERSION)\\s+(["'])(?:1\\.1|1\\.2|1\\.2-basic)-messages\\1\\s*\\.?\\s*(?:#.*)?$/im.test(text)) finish();
          });
          body.on('end', finish);
          body.on('error', (e) => { console.error(e && e.message ? e.message : String(e)); process.exit(5); });
          return;
        }
        const out = fs.createWriteStream(outFile);
        body.pipe(out);
        body.on('error', (e) => { console.error(e && e.message ? e.message : String(e)); process.exit(5); });
        out.on('error', (e) => { console.error(e && e.message ? e.message : String(e)); process.exit(6); });
        out.on('finish', () => process.exit(0));
      });
      req.on('error', (e) => { console.error(e && e.message ? e.message : String(e)); process.exit(5); });
      req.end();
    }
    requestUrl(urlArg, 0);
  `;
}

function __readHttpPrefixSync(sourceLabel, byteLimit = 64 * 1024) {
  const cp = require('node:child_process');
  const r = cp.spawnSync(process.execPath, ['-e', __httpFetchScriptBody({ prefixOnly: true }), sourceLabel, '', String(byteLimit)], {
    encoding: 'utf8',
    maxBuffer: byteLimit + 16 * 1024,
  });
  if (r.status !== 0) throw new Error(`Failed to dereference ${sourceLabel}${r.stderr ? ': ' + String(r.stderr).trim() : ''}`);
  return r.stdout;
}

function __openHttpTextStream(sourceLabel, redirects = 0) {
  const maxRedirects = 10;
  return new Promise((resolve, reject) => {
    if (redirects > maxRedirects) {
      reject(new Error('Too many redirects'));
      return;
    }

    let parsed;
    try {
      parsed = new URL(sourceLabel);
    } catch (e) {
      reject(e);
      return;
    }

    const mod = parsed.protocol === 'https:' ? https : parsed.protocol === 'http:' ? http : null;
    if (!mod) {
      reject(new Error(`Unsupported protocol ${parsed.protocol}`));
      return;
    }

    const req = mod.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || undefined,
        path: parsed.pathname + parsed.search,
        headers: {
          accept: 'text/n3, text/turtle, application/trig, application/n-triples, application/n-quads, text/plain;q=0.8, */*;q=0.01',
          'accept-encoding': 'identity',
          'user-agent': 'eyeling-rdf-message-stream',
        },
      },
      (res) => {
        const sc = res.statusCode || 0;
        if (sc >= 300 && sc < 400 && res.headers && res.headers.location) {
          const next = new URL(res.headers.location, sourceLabel).toString();
          res.resume();
          resolve(__openHttpTextStream(next, redirects + 1));
          return;
        }
        if (sc < 200 || sc >= 300) {
          res.resume();
          reject(new Error(`HTTP status ${sc}`));
          return;
        }

        const enc = String((res.headers && res.headers['content-encoding']) || '').toLowerCase();
        let body = res;
        if (enc.includes('gzip')) body = res.pipe(zlib.createGunzip());
        else if (enc.includes('deflate')) body = res.pipe(zlib.createInflate());
        else if (enc.includes('br')) body = res.pipe(zlib.createBrotliDecompress());
        resolve(body);
      },
    );
    req.on('error', reject);
    req.end();
  });
}

async function forEachLineInHttpSource(sourceLabel, onLine) {
  const body = await __openHttpTextStream(sourceLabel);
  await new Promise((resolve, reject) => {
    let settled = false;
    function done(err) {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve();
    }

    const rl = readline.createInterface({ input: body, crlfDelay: Infinity });
    rl.on('line', (line) => {
      try {
        onLine(line + '\n');
      } catch (e) {
        try { rl.close(); } catch {}
        if (body && typeof body.destroy === 'function') {
          try { body.destroy(); } catch {}
        }
        done(e);
      }
    });
    rl.on('close', () => done());
    rl.on('error', done);
    body.on('error', done);
  });
}

const RDF_MESSAGE_VERSION_RE = /^\s*(?:@version|VERSION)\s+(["'])(?:1\.1|1\.2|1\.2-basic)-messages\1\s*\.?\s*(?:#.*)?$/im;
const RDF_MESSAGE_VERSION_LINE_RE = /^\s*(?:@version|VERSION)\s+(["'])(?:1\.1|1\.2|1\.2-basic)-messages\1\s*\.?\s*(?:#.*)?$/i;
const RDF_DIRECTIVE_LINE_RE = /^\s*(?:@?(?:prefix|base)\b|PREFIX\b|BASE\b)/i;
const RDF_MESSAGE_DELIMITER_LINE_RE = /^\s*(?:MESSAGE\b|@message\s*\.?)\s*(?:#.*)?$/i;
const LOG_NAME_OF_IRI = '<http://www.w3.org/2000/10/swap/log#nameOf>';
const RDF_TYPE_IRI = '<http://www.w3.org/1999/02/22-rdf-syntax-ns#type>';
const XSD_INTEGER_IRI = '<http://www.w3.org/2001/XMLSchema#integer>';
const EYMSG_NS = 'https://eyereasoner.github.io/eyeling/vocab/message#';
const EYMSG_IRIS = Object.freeze({
  RDFMessageStream: `<${EYMSG_NS}RDFMessageStream>`,
  MessageEnvelope: `<${EYMSG_NS}MessageEnvelope>`,
  envelope: `<${EYMSG_NS}envelope>`,
  firstEnvelope: `<${EYMSG_NS}firstEnvelope>`,
  lastEnvelope: `<${EYMSG_NS}lastEnvelope>`,
  orderedEnvelopes: `<${EYMSG_NS}orderedEnvelopes>`,
  offset: `<${EYMSG_NS}offset>`,
  payloadGraph: `<${EYMSG_NS}payloadGraph>`,
  payloadKind: `<${EYMSG_NS}payloadKind>`,
  empty: `<${EYMSG_NS}empty>`,
  nonEmpty: `<${EYMSG_NS}nonEmpty>`,
});

function simpleHashText(s) {
  let h = 0x811c9dc5;
  const text = String(s || '');
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

function __isLocalPathSource(sourceLabel) {
  return typeof sourceLabel === 'string' && sourceLabel !== '<stdin>' && !/^(https?:|file:\/\/)/i.test(sourceLabel);
}

function __localPathForSource(sourceLabel) {
  if (__isLocalPathSource(sourceLabel)) return sourceLabel;
  if (typeof sourceLabel === 'string' && /^file:\/\//i.test(sourceLabel)) return fileURLToPath(sourceLabel);
  return null;
}

function __sourceLooksLikeRdfMessageLogSync(sourceLabel) {
  const filePath = __localPathForSource(sourceLabel);
  if (filePath) {
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.allocUnsafe(64 * 1024);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      return RDF_MESSAGE_VERSION_RE.test(buf.toString('utf8', 0, n));
    } finally {
      fs.closeSync(fd);
    }
  }
  if (__isHttpSource(sourceLabel)) {
    return RDF_MESSAGE_VERSION_RE.test(__readHttpPrefixSync(sourceLabel));
  }
  return RDF_MESSAGE_VERSION_RE.test(__readInputSourceSync(sourceLabel));
}

function stripRdfDirectiveLines(text) {
  return String(text || '')
    .split(/(?<=\r\n|\n|\r)/)
    .filter((line) => !RDF_DIRECTIVE_LINE_RE.test(line) && !RDF_MESSAGE_VERSION_LINE_RE.test(line))
    .join('');
}

function hasRdfPayload(text) {
  return String(text || '')
    .split(/\r\n|\n|\r/)
    .some((line) => {
      const trimmed = line.replace(/#.*$/g, '').trim();
      return trimmed && !RDF_DIRECTIVE_LINE_RE.test(trimmed) && !RDF_MESSAGE_VERSION_LINE_RE.test(trimmed);
    });
}

function addRdfDirective(directives, seen, line) {
  if (!RDF_DIRECTIVE_LINE_RE.test(line)) return;
  const key = line.trim();
  if (!key || seen.has(key)) return;
  seen.add(key);
  directives.push(line.endsWith('\n') || line.endsWith('\r') ? line : line + '\n');
}

function normalizeStreamingPayloadChunk(chunk, directives) {
  const prelude = directives.join('');
  const normalized = normalizeRdfCompatibility(prelude + String(chunk || ''));
  return stripRdfDirectiveLines(normalized).trim();
}

function buildSingleMessageReplayDocument({ sourceLabel, messageIndex, chunk, directives }) {
  const hash = simpleHashText(sourceLabel || '<stream>');
  const base = `urn:eyeling:message-stream:${hash}`;
  const padded = String(messageIndex).padStart(6, '0');
  const stream = `<${base}#stream>`;
  const envelope = `<${base}#m${padded}>`;
  const payload = `<${base}#m${padded}/payload>`;
  const body = normalizeStreamingPayloadChunk(chunk, directives);
  const hasBody = hasRdfPayload(body);
  const out = [];

  out.push(...directives.map((line) => line.trim()).filter(Boolean));
  out.push(`${stream} ${RDF_TYPE_IRI} ${EYMSG_IRIS.RDFMessageStream} .`);
  out.push(`${stream} ${EYMSG_IRIS.envelope} ${envelope} .`);
  out.push(`${stream} ${EYMSG_IRIS.orderedEnvelopes} (${envelope}) .`);
  out.push(`${stream} ${EYMSG_IRIS.firstEnvelope} ${envelope} .`);
  out.push(`${stream} ${EYMSG_IRIS.lastEnvelope} ${envelope} .`);
  out.push(`${envelope} ${RDF_TYPE_IRI} ${EYMSG_IRIS.MessageEnvelope} .`);
  out.push(`${envelope} ${EYMSG_IRIS.offset} "${messageIndex}"^^${XSD_INTEGER_IRI} .`);
  out.push(`${envelope} ${EYMSG_IRIS.payloadKind} ${hasBody ? EYMSG_IRIS.nonEmpty : EYMSG_IRIS.empty} .`);
  if (hasBody) {
    out.push(`${envelope} ${EYMSG_IRIS.payloadGraph} ${payload} .`);
    out.push(`${payload} ${LOG_NAME_OF_IRI} {`);
    out.push(body);
    out.push(`} .`);
  }
  return out.join('\n') + '\n';
}

function forEachRdfMessageChunkInText(text, onMessage) {
  const directives = [];
  const seenDirectives = new Set();
  let chunk = '';
  let messageIndex = 1;
  let sawVersion = false;
  let sawDelimiter = false;

  function emit() {
    onMessage({ messageIndex, chunk, directives: directives.slice() });
    messageIndex += 1;
    chunk = '';
  }

  const lines = String(text || '').match(/.*(?:\r\n|\n|\r)|.+$/g) || [];
  for (const line of lines) {
    if (RDF_MESSAGE_VERSION_LINE_RE.test(line)) {
      sawVersion = true;
      continue;
    }
    if (RDF_MESSAGE_DELIMITER_LINE_RE.test(line)) {
      emit();
      sawDelimiter = true;
      continue;
    }
    addRdfDirective(directives, seenDirectives, line);
    chunk += line;
  }
  if (!sawVersion) throw new Error('not an RDF Message Log: missing VERSION "*-messages" directive');
  if (sawDelimiter || hasRdfPayload(chunk)) emit();
}

function forEachLineInFileSync(filePath, onLine) {
  const fd = fs.openSync(filePath, 'r');
  const decoder = new TextDecoder('utf8');
  const buf = Buffer.allocUnsafe(64 * 1024);
  let carry = '';
  try {
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      carry += decoder.decode(buf.subarray(0, n), { stream: true });
      for (;;) {
        const m = /\r\n|\n|\r/.exec(carry);
        if (!m) break;
        const end = m.index + m[0].length;
        onLine(carry.slice(0, end));
        carry = carry.slice(end);
      }
    }
    carry += decoder.decode();
    if (carry) onLine(carry);
  } finally {
    fs.closeSync(fd);
  }
}

function forEachRdfMessageChunkInFileSync(filePath, onMessage) {
  const directives = [];
  const seenDirectives = new Set();
  let chunk = '';
  let messageIndex = 1;
  let sawVersion = false;
  let sawDelimiter = false;

  function emit() {
    onMessage({ messageIndex, chunk, directives: directives.slice() });
    messageIndex += 1;
    chunk = '';
  }

  forEachLineInFileSync(filePath, (line) => {
    if (RDF_MESSAGE_VERSION_LINE_RE.test(line)) {
      sawVersion = true;
      return;
    }
    if (RDF_MESSAGE_DELIMITER_LINE_RE.test(line)) {
      emit();
      sawDelimiter = true;
      return;
    }
    addRdfDirective(directives, seenDirectives, line);
    chunk += line;
  });

  if (!sawVersion) throw new Error('not an RDF Message Log: missing VERSION "*-messages" directive');
  if (sawDelimiter || hasRdfPayload(chunk)) emit();
}


function __forEachRdfMessageChunkSync(sourceLabel, onMessage) {
  const filePath = __localPathForSource(sourceLabel);
  if (filePath) {
    forEachRdfMessageChunkInFileSync(filePath, onMessage);
    return;
  }
  if (__isHttpSource(sourceLabel)) {
    throw new Error('internal error: HTTP RDF Message Logs must be streamed asynchronously');
  }
  forEachRdfMessageChunkInText(__readInputSourceSync(sourceLabel), onMessage);
}


async function forEachRdfMessageChunkInHttpSource(sourceLabel, onMessage) {
  const directives = [];
  const seenDirectives = new Set();
  let chunk = '';
  let messageIndex = 1;
  let sawVersion = false;
  let sawDelimiter = false;

  function emit() {
    onMessage({ messageIndex, chunk, directives: directives.slice() });
    messageIndex += 1;
    chunk = '';
  }

  await forEachLineInHttpSource(sourceLabel, (line) => {
    if (RDF_MESSAGE_VERSION_LINE_RE.test(line)) {
      sawVersion = true;
      return;
    }
    if (RDF_MESSAGE_DELIMITER_LINE_RE.test(line)) {
      emit();
      sawDelimiter = true;
      return;
    }
    addRdfDirective(directives, seenDirectives, line);
    chunk += line;
  });

  if (!sawVersion) throw new Error('not an RDF Message Log: missing VERSION "*-messages" directive');
  if (sawDelimiter || hasRdfPayload(chunk)) emit();
}

async function __forEachRdfMessageChunk(sourceLabel, onMessage) {
  if (__isHttpSource(sourceLabel)) {
    await forEachRdfMessageChunkInHttpSource(sourceLabel, onMessage);
    return;
  }
  __forEachRdfMessageChunkSync(sourceLabel, onMessage);
}

function factsContainOutputStrings(triplesForOutput) {
  const LOG_OUTPUT_STRING = 'http://www.w3.org/2000/10/swap/log#outputString';
  return (
    Array.isArray(triplesForOutput) &&
    triplesForOutput.some(
      (tr) => tr && tr.p && tr.p.constructor && tr.p.constructor.name === 'Iri' && tr.p.value === LOG_OUTPUT_STRING,
    )
  );
}

function programMayProduceOutputStrings(topLevelTriples, forwardRules, logQueryRules) {
  const hasOutputStringPredicate = (trs) => factsContainOutputStrings(trs);
  if (hasOutputStringPredicate(topLevelTriples)) return true;
  if (Array.isArray(forwardRules) && forwardRules.some((r) => hasOutputStringPredicate(r && r.conclusion))) return true;
  if (Array.isArray(logQueryRules) && logQueryRules.some((r) => hasOutputStringPredicate(r && r.conclusion))) return true;
  return false;
}

function runParsedDocumentOnce(mergedDocument, { rdfMode = false, outputPrefixes = null } = {}) {
  const prefixes = mergedDocument.prefixes;
  const triples = mergedDocument.triples;
  const frules = mergedDocument.frules;
  const brules = mergedDocument.brules;
  const qrules = mergedDocument.logQueryRules;

  engine.materializeRdfLists(triples, frules.concat(qrules || []), brules);
  const facts = triples.slice();
  const hasQueries = Array.isArray(qrules) && qrules.length;
  const mayAutoRenderOutputStrings = programMayProduceOutputStrings(triples, frules, qrules);

  let derived = [];
  let outTriples = [];
  let queryDerived = [];
  if (hasQueries) {
    const res = engine.forwardChainAndCollectLogQueryConclusions(facts, frules, brules, qrules, null, { captureExplanations: false, prefixes });
    derived = res.derived;
    outTriples = res.queryTriples;
    queryDerived = res.queryDerived || [];
  } else {
    const skipDerivedCollection = mayAutoRenderOutputStrings;
    derived = engine.forwardChain(facts, frules, brules, null, {
      captureExplanations: false,
      collectDerived: !skipDerivedCollection,
      prefixes,
    });
    outTriples = skipDerivedCollection ? [] : derived.map((df) => df.fact);
  }

  const renderedOutputTriples = hasQueries ? outTriples : facts;
  if (factsContainOutputStrings(renderedOutputTriples)) {
    process.stdout.write(engine.collectOutputStringsFromFacts(renderedOutputTriples, prefixes));
    return { facts, derived, outTriples, queryDerived, queryMode: !!hasQueries };
  }

  const outPrefixEnv = outputPrefixes || prefixes;
  if (rdfMode) {
    for (const tr of outTriples) console.log(engine.tripleToRdfCompatible(tr, outPrefixEnv));
  } else if (hasQueries) {
    const bodyText = engine.prettyPrintQueryTriples(outTriples, outPrefixEnv);
    if (bodyText) process.stdout.write(String(bodyText).replace(/\s*$/g, '') + '\n');
  } else {
    for (const df of derived) console.log(engine.tripleToN3(df.fact, outPrefixEnv));
  }
  return { facts, derived, outTriples, queryDerived, queryMode: !!hasQueries };
}

async function createCliStore({ storeName, storePath = null, storeClear = false } = {}) {
  if (!storeName) return null;
  return engine.createFactStore({ name: storeName, path: storePath || undefined, clear: !!storeClear });
}

async function persistRunResultToStore(store, runResult) {
  if (!store || !runResult) return;
  await store.batchAdd(runResult.facts || [], 'explicit');
  await store.batchAdd((runResult.derived || []).map((df) => df.fact), 'inferred');
  await store.batchAdd((runResult.queryDerived || []).map((df) => df.fact), 'inferred');
  await store.batchAdd(runResult.outTriples || [], 'inferred');
}

// Output writers.
//
// The default mode's contract is "derive everything first, then print", so the
// whole result is in hand before a byte is written and chunking is invisible —
// one write per few thousand triples instead of one per triple. Streaming mode
// promises a triple appears as soon as it is derived, so it must NOT buffer;
// it still skips console.log, which formats and colour-checks every call for a
// string that is already a string.
const OUTPUT_CHUNK_LINES = 4096;

function makeLineWriter(buffered) {
  if (!buffered) {
    return {
      write(line) {
        process.stdout.write(line + '\n');
      },
      flush() {},
    };
  }
  let buf = [];
  return {
    write(line) {
      buf.push(line);
      if (buf.length >= OUTPUT_CHUNK_LINES) this.flush();
    },
    flush() {
      if (!buf.length) return;
      process.stdout.write(buf.join('\n') + '\n');
      buf = [];
    },
  };
}

function sourceLooksLikeLineBasedRdf(sourceLabel) {
  if (typeof sourceLabel !== 'string') return false;
  const clean = sourceLabel.split(/[?#]/, 1)[0].toLowerCase();
  return /\.(?:nt|nq)(?:\.gz|\.br|\.deflate)?$/.test(clean);
}

function parseLineBasedRdfLine(line, { sourceLabel, lineNumber, rdfMode }) {
  const text = String(line || '');
  if (!text.trim() || /^\s*#/.test(text)) return [];
  const doc = parseN3Text(text, {
    baseIri: __sourceLabelToBaseIri(sourceLabel),
    label: `${sourceLabel}:${lineNumber}`,
    keepSourceArtifacts: false,
    sourceLocations: false,
    rdf: rdfMode,
  });
  return doc.triples || [];
}

async function ingestLineBasedRdfSourceToStore(sourceLabel, store, { rdfMode = true } = {}) {
  let lineNumber = 0;
  let count = 0;
  const onLine = async (line) => {
    lineNumber += 1;
    let triples;
    try {
      triples = parseLineBasedRdfLine(line, { sourceLabel, lineNumber, rdfMode });
    } catch (e) {
      if (e && e.name === 'N3SyntaxError') {
        throw new Error(formatN3SyntaxError(e, line, `${sourceLabel}:${lineNumber}`));
      }
      throw e;
    }
    count += await store.batchAdd(triples, 'explicit');
  };

  const filePath = __localPathForSource(sourceLabel);
  if (filePath) {
    const fd = fs.openSync(filePath, 'r');
    const decoder = new TextDecoder('utf8');
    const buf = Buffer.allocUnsafe(64 * 1024);
    let carry = '';
    try {
      for (;;) {
        const n = fs.readSync(fd, buf, 0, buf.length, null);
        if (n === 0) break;
        carry += decoder.decode(buf.subarray(0, n), { stream: true });
        for (;;) {
          const m = /\r\n|\n|\r/.exec(carry);
          if (!m) break;
          const end = m.index + m[0].length;
          await onLine(carry.slice(0, end));
          carry = carry.slice(end);
        }
      }
      carry += decoder.decode();
      if (carry) await onLine(carry);
    } finally {
      fs.closeSync(fd);
    }
    return count;
  }

  if (__isHttpSource(sourceLabel)) {
    const body = await __openHttpTextStream(sourceLabel);
    const rl = readline.createInterface({ input: body, crlfDelay: Infinity });
    for await (const line of rl) await onLine(line + '\n');
    return count;
  }

  const text = __readInputSourceSync(sourceLabel);
  for (const line of text.match(/.*(?:\r\n|\n|\r)|.+$/g) || []) await onLine(line);
  return count;
}


async function runStreamMessagesMode(sourceLabels, { rdfMode, storeName = null, storePath = null, storeClear = false } = {}) {
  const ordinarySourceLabels = [];
  const messageSourceLabels = [];

  for (const sourceLabel of sourceLabels) {
    try {
      if (__sourceLooksLikeRdfMessageLogSync(sourceLabel)) messageSourceLabels.push(sourceLabel);
      else ordinarySourceLabels.push(sourceLabel);
    } catch (e) {
      console.error(`Error reading source ${JSON.stringify(sourceLabel)}: ${e && e.message ? e.message : String(e)}`);
      process.exit(1);
    }
  }

  if (!messageSourceLabels.length) {
    console.error('Error: --stream-messages did not find any RDF Message Log input.');
    process.exit(1);
  }

  const programSources = [];
  for (const sourceLabel of ordinarySourceLabels) {
    let text;
    try {
      text = __readInputSourceSync(sourceLabel);
    } catch (e) {
      if (sourceLabel === '<stdin>') console.error(`Error reading stdin: ${e.message}`);
      else console.error(`Error reading source ${JSON.stringify(sourceLabel)}: ${e.message}`);
      process.exit(1);
    }

    try {
      programSources.push(
        parseN3Text(text, {
          baseIri: __sourceLabelToBaseIri(sourceLabel),
          label: sourceLabel,
          keepSourceArtifacts: false,
          sourceLocations: false,
          rdf: rdfMode,
        }),
      );
    } catch (e) {
      if (e && e.name === 'N3SyntaxError') {
        console.error(formatN3SyntaxError(e, text, sourceLabel));
        process.exit(1);
      }
      throw e;
    }
  }

  const store = await createCliStore({ storeName, storePath, storeClear });
  let pendingStoreWrites = Promise.resolve();

  const fullIriPrefixes = new PrefixEnv({});
  try {
    for (const messageSourceLabel of messageSourceLabels) {
      try {
        await __forEachRdfMessageChunk(messageSourceLabel, ({ messageIndex, chunk, directives }) => {
          const messageText = buildSingleMessageReplayDocument({
            sourceLabel: messageSourceLabel,
            messageIndex,
            chunk,
            directives,
          });
          let messageDoc;
          try {
            messageDoc = parseN3Text(messageText, {
              baseIri: `${__sourceLabelToBaseIri(messageSourceLabel)}#message-${messageIndex}`,
              label: `${messageSourceLabel}#message-${messageIndex}`,
              keepSourceArtifacts: false,
              sourceLocations: false,
              rdf: false,
            });
          } catch (e) {
            if (e && e.name === 'N3SyntaxError') {
              console.error(formatN3SyntaxError(e, messageText, `${messageSourceLabel}#message-${messageIndex}`));
              process.exit(1);
            }
            throw e;
          }

          const merged = mergeParsedDocuments(programSources.concat([messageDoc]));
          const result = runParsedDocumentOnce(merged, { rdfMode, outputPrefixes: fullIriPrefixes });
          if (store) pendingStoreWrites = pendingStoreWrites.then(() => persistRunResultToStore(store, result));
        });
      } catch (e) {
        console.error(`Error streaming RDF Message Log ${JSON.stringify(messageSourceLabel)}: ${e && e.message ? e.message : String(e)}`);
        process.exit(1);
      }
    }
    await pendingStoreWrites;
  } finally {
    if (store && typeof store.close === 'function') await store.close();
  }
}

async function main() {
  // Drop "node" and script name; keep only user-provided args
  // Expand combined short options: -pt == -p -t
  const argvRaw = process.argv.slice(2);
  const argv = [];
  for (const a of argvRaw) {
    if (a === '-' || !a.startsWith('-') || a.startsWith('--') || a.length === 2) {
      argv.push(a);
      continue;
    }
    // Combined short flags (the long --builtin option takes a value)
    for (const ch of a.slice(1)) argv.push('-' + ch);
  }
  const prog = String(process.argv[1] || 'eyeling')
    .split(/\//)
    .pop();

  function printHelp(toStderr = false) {
    const msg =
      `Usage: ${prog} [options] [file-or-url.n3|- ...]\n\n` +
      `When no file is given and stdin is piped, read N3 from stdin.\n` +
      `When multiple inputs are given, parse each source separately, merge ASTs, then reason once.\n\n` +
      `Options:\n` +
      `  -a, --ast                    Print parsed AST as JSON and exit.\n` +
      `      --builtin <module.js>    Load a custom builtin module (repeatable).\n` +
      `  -d, --deterministic-skolem   Make log:skolem stable across reasoning runs.\n` +
      `  -e, --enforce-https          Rewrite http:// IRIs to https:// for log dereferencing builtins.\n` +
      `  -h, --help                   Show this help and exit.\n` +
      `      --max-frames <n>         Backward-proof search frame limit (default ${engine.DEFAULT_MAX_SEARCH_FRAMES}; 0 removes it).\n` +
      `  -p, --proof                  Enable proof explanations.\n` +
      `      --check-proof FILE       Check a saved proof against this program.\n` +
      `  -r, --rdf                    Enable RDF/TriG input/output compatibility.\n` +
      `      --stream-messages        Process RDF Message Logs one message at a time under -r.\n` +
      `      --store <name>           Use an optional persistent fact store.\n` +
      `      --store-clear            Clear the named store before this run.\n` +
      `      --store-path <dir>       Node.js persistent store directory.\n` +
      `  -s, --super-restricted       Disable all builtins except => and <=.\n` +
      `  -t, --stream                 Stream derived triples as soon as they are derived.\n` +
      `  -v, --version                Print version and exit.\n`;
    (toStderr ? console.error : console.log)(msg);
  }

  // --help / -h: print help and exit
  if (argv.includes('--help') || argv.includes('-h')) {
    printHelp(false);
    process.exit(0);
  }

  // --version / -v: print version and exit
  if (argv.includes('--version') || argv.includes('-v')) {
    console.log(`eyeling v${engine.version}`);
    process.exit(0);
  }

  const builtinModules = [];
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--builtin') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) {
        console.error('Error: --builtin expects a module path.');
        process.exit(1);
      }
      builtinModules.push(next);
      i += 1;
      continue;
    }
    if (typeof a === 'string' && a.startsWith('--builtin=')) {
      builtinModules.push(a.slice('--builtin='.length));
      continue;
    }
    if (a === '--store') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) {
        console.error('Error: --store expects a store name.');
        process.exit(1);
      }
      argv.__storeName = next;
      i += 1;
      continue;
    }
    if (typeof a === 'string' && a.startsWith('--store=')) {
      argv.__storeName = a.slice('--store='.length);
      continue;
    }
    if (a === '--store-path') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) {
        console.error('Error: --store-path expects a directory path.');
        process.exit(1);
      }
      argv.__storePath = next;
      i += 1;
      continue;
    }
    if (typeof a === 'string' && a.startsWith('--store-path=')) {
      argv.__storePath = a.slice('--store-path='.length);
      continue;
    }
    if (a === '--max-frames' || (typeof a === 'string' && a.startsWith('--max-frames='))) {
      let value;
      if (a === '--max-frames') {
        value = argv[i + 1];
        i += 1;
      } else {
        value = a.slice('--max-frames='.length);
      }
      const n = Number(value);
      if (value === undefined || !Number.isFinite(n) || n < 0) {
        console.error('Error: --max-frames expects a non-negative number (0 removes the limit).');
        process.exit(1);
      }
      argv.__maxFrames = n;
      continue;
    }
    if (a === '--check-proof' || a.startsWith('--check-proof=')) {
      let value;
      if (a === '--check-proof') {
        value = argv[i + 1];
        i += 1;
      } else {
        value = a.slice('--check-proof='.length);
      }
      if (!value || value.startsWith('-')) {
        console.error('Error: --check-proof expects a proof document.');
        process.exit(1);
      }
      argv.__checkProof = value;
      continue;
    }
    if (a === '--store-clear') continue;
    if (a === '-' || !a.startsWith('-')) positional.push(a);
  }

  const showAst = argv.includes('--ast') || argv.includes('-a');
  const streamMode = argv.includes('--stream') || argv.includes('-t');
  const streamMessagesMode = argv.includes('--stream-messages');
  const rdfMode = argv.includes('--rdf') || argv.includes('-r');
  const storeName = argv.__storeName || null;
  const storePath = argv.__storePath || null;
  const storeClear = argv.includes('--store-clear');

  // --enforce-https: rewrite http:// -> https:// for log dereferencing builtins
  if (argv.includes('--enforce-https') || argv.includes('-e')) {
    engine.setEnforceHttpsEnabled(true);
  }

  // --deterministic-skolem / -d: make log:skolem stable across runs
  if (argv.includes('--deterministic-skolem') || argv.includes('-d')) {
    if (typeof engine.setDeterministicSkolemEnabled === 'function') engine.setDeterministicSkolemEnabled(true);
  }

  // --proof / -p: enable proof explanations as N3 proof graphs
  if (argv.includes('--proof') || argv.includes('--proof-comments') || argv.includes('-p')) {
    engine.setProofCommentsEnabled(true);
  }

  // --max-frames: bound the backward prover so a goal that cannot terminate
  // reports itself instead of being aborted by V8 on an out-of-memory.
  if (typeof argv.__maxFrames === 'number' && typeof engine.setMaxSearchFrames === 'function') {
    engine.setMaxSearchFrames(argv.__maxFrames);
  }

  // --super-restricted / -s: disable all builtins except => / <=
  if (argv.includes('--super-restricted') || argv.includes('-s')) {
    if (typeof engine.setSuperRestrictedMode === 'function') engine.setSuperRestrictedMode(true);
  }


  if (streamMessagesMode) {
    if (!rdfMode) {
      console.error('Error: --stream-messages requires -r/--rdf.');
      process.exit(1);
    }
    if (showAst) {
      console.error('Error: --stream-messages cannot be combined with --ast.');
      process.exit(1);
    }
    if (streamMode) {
      console.error('Error: --stream-messages cannot be combined with --stream.');
      process.exit(1);
    }
    if (engine.getProofCommentsEnabled()) {
      console.error('Error: --stream-messages currently does not support proof output.');
      process.exit(1);
    }
  }

  // Positional args (one or more N3 sources).
  const useImplicitStdin = positional.length === 0 && !process.stdin.isTTY;
  if (positional.length === 0 && !useImplicitStdin) {
    printHelp(false);
    process.exit(0);
  }

  for (const spec of builtinModules) {
    try {
      if (typeof engine.loadBuiltinModule === 'function')
        engine.loadBuiltinModule(spec, { resolveFrom: process.cwd() });
    } catch (e) {
      console.error(`Error loading builtin module ${JSON.stringify(spec)}: ${e && e.message ? e.message : String(e)}`);
      process.exit(1);
    }
  }

  let sourceLabels = useImplicitStdin ? ['<stdin>'] : positional.map((item) => (item === '-' ? '<stdin>' : item));
  if (sourceLabels.filter((item) => item === '<stdin>').length > 1) {
    console.error('Error: stdin can only be used once.');
    process.exit(1);
  }

  // --check-proof: re-perform every inference a saved proof records against
  // the program it claims to come from. This reasons about nothing; it only
  // verifies what the document says.
  if (argv.__checkProof) {
    const { checkProofDocument, verdict } = require('./check-proof');
    const proofText = fs.readFileSync(argv.__checkProof, 'utf8');
    const sources = sourceLabels.map((label) => ({
      text: fs.readFileSync(label === '<stdin>' ? 0 : label, 'utf8'),
      label,
    }));
    const parsed = sources.map(({ text, label }) => parseN3Text(text, { label, sourceLocations: true }));
    const program = parsed.length === 1 ? parsed[0] : mergeParsedDocuments(parsed);
    const report = checkProofDocument(program, proofText, { label: argv.__checkProof });
    for (const failure of report.failures.slice(0, 10)) {
      console.error(`  [${failure.condition}] ${failure.conclusion} -- ${failure.detail}`);
    }
    console.log(verdict(report));
    for (const [kind, count] of Object.entries(report.counts).sort()) console.log(`  ${count} ${kind}`);
    if (!report.valid) process.exit(1);
    return;
  }

  if (streamMessagesMode) {
    await runStreamMessagesMode(sourceLabels, { rdfMode, storeName, storePath, storeClear });
    return;
  }

  if (storeName && rdfMode) {
    const lineBasedSources = sourceLabels.filter(sourceLooksLikeLineBasedRdf);
    if (lineBasedSources.length) {
      if (showAst) {
        console.error('Error: line-based --store ingestion cannot be combined with --ast.');
        process.exit(1);
      }
      if (streamMode) {
        console.error('Error: line-based --store ingestion cannot be combined with --stream.');
        process.exit(1);
      }
      if (engine.getProofCommentsEnabled()) {
        console.error('Error: line-based --store ingestion currently does not support proof output.');
        process.exit(1);
      }

      const store = await createCliStore({ storeName, storePath, storeClear });
      try {
        for (const sourceLabel of lineBasedSources) {
          try {
            await ingestLineBasedRdfSourceToStore(sourceLabel, store, { rdfMode });
          } catch (e) {
            console.error(`Error streaming RDF source ${JSON.stringify(sourceLabel)}: ${e && e.message ? e.message : String(e)}`);
            process.exit(1);
          }
        }

        sourceLabels = sourceLabels.filter((sourceLabel) => !sourceLooksLikeLineBasedRdf(sourceLabel));
        if (!sourceLabels.length) return;

        const parsedRuleSources = [];
        for (const sourceLabel of sourceLabels) {
          let text;
          try {
            text = __readInputSourceSync(sourceLabel);
          } catch (e) {
            if (sourceLabel === '<stdin>') console.error(`Error reading stdin: ${e.message}`);
            else console.error(`Error reading source ${JSON.stringify(sourceLabel)}: ${e.message}`);
            process.exit(1);
          }

          try {
            parsedRuleSources.push(
              parseN3Text(text, {
                baseIri: __sourceLabelToBaseIri(sourceLabel),
                label: sourceLabel,
                collectUsedPrefixes: false,
                keepSourceArtifacts: false,
                sourceLocations: false,
                rdf: rdfMode,
              }),
            );
          } catch (e) {
            if (e && e.name === 'N3SyntaxError') {
              console.error(formatN3SyntaxError(e, text, sourceLabel));
              process.exit(1);
            }
            throw e;
          }
        }

        const mergedRuleDocument = mergeParsedDocuments(parsedRuleSources);
        const result = await engine.runStoreBacked(mergedRuleDocument, store, { rdf: rdfMode });
        const outTriples = result.queryMode ? result.queryTriples || [] : (result.derived || []).map((df) => df.fact);
        if (result.queryMode) {
          const bodyText = engine.prettyPrintQueryTriples(outTriples, result.prefixes);
          if (bodyText) process.stdout.write(String(bodyText).replace(/\s*$/g, '') + '\n');
        } else {
          for (const tr of outTriples) console.log(engine.tripleToRdfCompatible(tr, result.prefixes));
        }
        return;
      } finally {
        if (store && typeof store.close === 'function') await store.close();
      }
    }
  }

  const parsedSources = [];
  for (const sourceLabel of sourceLabels) {
    let text;
    try {
      text = __readInputSourceSync(sourceLabel);
    } catch (e) {
      if (sourceLabel === '<stdin>') console.error(`Error reading stdin: ${e.message}`);
      else console.error(`Error reading source ${JSON.stringify(sourceLabel)}: ${e.message}`);
      process.exit(1);
    }

    try {
      parsedSources.push(
        parseN3Text(text, {
          baseIri: __sourceLabelToBaseIri(sourceLabel),
          label: sourceLabel,
          collectUsedPrefixes: streamMode,
          keepSourceArtifacts: false,
          sourceLocations: engine.getProofCommentsEnabled(),
          rdf: rdfMode,
        }),
      );
    } catch (e) {
      if (e && e.name === 'N3SyntaxError') {
        console.error(formatN3SyntaxError(e, text, sourceLabel));
        process.exit(1);
      }
      throw e;
    }
  }

  const mergedDocument = mergeParsedDocuments(parsedSources);
  const prefixes = mergedDocument.prefixes;
  const triples = mergedDocument.triples;
  const frules = mergedDocument.frules;
  const brules = mergedDocument.brules;
  const qrules = mergedDocument.logQueryRules;
  if (showAst) {
    function astReplacer(unusedJsonKey, value) {
      if (value instanceof Set) return Array.from(value);
      if (value && typeof value === 'object' && value.constructor) {
        const t = value.constructor.name;
        if (t && t !== 'Object' && t !== 'Array') return { _type: t, ...value };
      }
      return value;
    }
    // For backwards compatibility, --ast prints exactly four top-level elements:
    //   [prefixes, triples, forwardRules, backwardRules]
    // log:query directives are output-selection statements and are not included
    // in the legacy AST contract expected by test suites and downstream tools.
    console.log(JSON.stringify([prefixes, triples, frules, brules], astReplacer, 2));
    process.exit(0);
  }

  // Materialize anonymous rdf:first/rdf:rest collections into list terms.
  // Named list nodes keep identity; list:* builtins can traverse them.
  engine.materializeRdfLists(triples, frules.concat(qrules || []), brules);

  // Keep non-ground top-level facts too (e.g., universally quantified N3 vars)
  // so they can participate in rule matching. Derived/output facts remain
  // ground-gated in the engine.
  const facts = triples.slice();

  const LOG_OUTPUT_STRING = 'http://www.w3.org/2000/10/swap/log#outputString';

  function programMayProduceOutputStrings(topLevelTriples, forwardRules, logQueryRules) {
    const hasOutputStringPredicate = (trs) =>
      Array.isArray(trs) &&
      trs.some(
        (tr) => tr && tr.p && tr.p.constructor && tr.p.constructor.name === 'Iri' && tr.p.value === LOG_OUTPUT_STRING,
      );

    if (hasOutputStringPredicate(topLevelTriples)) return true;
    if (Array.isArray(forwardRules) && forwardRules.some((r) => hasOutputStringPredicate(r && r.conclusion)))
      return true;
    if (Array.isArray(logQueryRules) && logQueryRules.some((r) => hasOutputStringPredicate(r && r.conclusion)))
      return true;
    return false;
  }

  
function factsContainOutputStrings(triplesForOutput) {
    return (
      Array.isArray(triplesForOutput) &&
      triplesForOutput.some(
        (tr) => tr && tr.p && tr.p.constructor && tr.p.constructor.name === 'Iri' && tr.p.value === LOG_OUTPUT_STRING,
      )
    );
  }

  // In --stream mode we print prefixes *before* any derivations happen.
  // To keep the header small and stable, emit only prefixes that are actually
  // used (as QNames) in the *input* N3 program.
  function restrictPrefixEnv(prefEnv, usedSet) {
    const m = {};
    for (const p of usedSet) {
      if (Object.prototype.hasOwnProperty.call(prefEnv.map, p)) {
        m[p] = prefEnv.map[p];
      }
    }
    return new PrefixEnv(m, prefEnv.baseIri || '');
  }

  // Streaming mode: print (input) prefixes first, then print derived triples as soon as they are found.
  // Note: when log:query directives are present, we cannot stream output because
  // the selected results depend on the saturated closure.
  const hasQueries = Array.isArray(qrules) && qrules.length;
  const mayAutoRenderOutputStrings = programMayProduceOutputStrings(triples, frules, qrules);

  if (storeName) {
    if (streamMode) {
      console.error('Error: --store cannot be combined with --stream yet.');
      process.exit(1);
    }

    const storeResult = await engine.runAsync(
      { prefixes, triples, frules, brules, logQueryRules: qrules },
      {
        proof: engine.getProofCommentsEnabled(),
        rdf: rdfMode,
        store: { name: storeName, clear: storeClear, path: storePath || undefined },
      },
    );

    const storeFacts = storeResult.facts || [];
    const storeDerived = storeResult.derived || [];
    const storeHasQueries = !!storeResult.queryMode;
    const storeOutTriples = storeHasQueries ? (storeResult.queryTriples || []) : (mayAutoRenderOutputStrings && !engine.getProofCommentsEnabled() ? [] : storeDerived.map((df) => df.fact));
    const storeOutDerived = storeHasQueries ? (storeResult.queryDerived || []) : storeDerived;
    const renderedOutputTriples = storeHasQueries ? storeOutTriples : storeFacts;

    if (factsContainOutputStrings(renderedOutputTriples)) {
      process.stdout.write(engine.collectOutputStringsFromFacts(renderedOutputTriples, prefixes));
      if (storeResult.store && typeof storeResult.store.close === 'function') await storeResult.store.close();
      return;
    }

    if (engine.getProofCommentsEnabled()) {
      process.stdout.write(engine.renderProofDocument(storeOutDerived, storeDerived.concat(storeOutDerived || []), triples, prefixes, brules, frules.concat(qrules || [])));
      if (storeResult.store && typeof storeResult.store.close === 'function') await storeResult.store.close();
      return;
    }

    let bodyText = '';
    if (rdfMode) bodyText = storeOutTriples.map((tr) => engine.tripleToRdfCompatible(tr, prefixes)).join('\n');
    else if (storeHasQueries) bodyText = engine.prettyPrintQueryTriples(storeOutTriples, prefixes);

    let usedPrefixes = prefixes.prefixesUsedForOutput(storeOutTriples);
    if (rdfMode && bodyText) usedPrefixes = usedPrefixes.filter(([pfx]) => pfx === '' || bodyText.includes(pfx + ':'));

    if (rdfMode && bodyText.includes('<<(')) {
      console.log('VERSION "1.2"');
      console.log();
    }

    for (const [pfx, base] of usedPrefixes) {
      if (pfx === '') console.log(`@prefix : <${base}> .`);
      else console.log(`@prefix ${pfx}: <${base}> .`);
    }
    if (storeOutTriples.length && usedPrefixes.length) console.log();

    if (bodyText) process.stdout.write(String(bodyText).replace(/\s*$/g, '') + '\n');
    else {
      const storeOut = makeLineWriter(true);
      for (const df of storeOutDerived) {
        storeOut.write(rdfMode ? engine.tripleToRdfCompatible(df.fact, prefixes) : engine.tripleToN3(df.fact, prefixes));
      }
      storeOut.flush();
    }

    if (storeResult.store && typeof storeResult.store.close === 'function') await storeResult.store.close();
    return;
  }

  if (streamMode && !hasQueries && !mayAutoRenderOutputStrings && !engine.getProofCommentsEnabled()) {
    const usedInInput = mergedDocument.usedPrefixes instanceof Set ? new Set(mergedDocument.usedPrefixes) : new Set();
    const outPrefixes = restrictPrefixEnv(prefixes, usedInInput);

    // Ensure log:trace uses the same compact prefix set as the output.
    engine.setTracePrefixes(outPrefixes);

    const entries = Object.entries(outPrefixes.map)
      .filter(([, base]) => !!base)
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

    for (const [pfx, base] of entries) {
      if (pfx === '') console.log(`@prefix : <${base}> .`);
      else console.log(`@prefix ${pfx}: <${base}> .`);
    }
    if (entries.length) console.log();

    // Unbuffered: --stream exists so a consumer sees each triple as it is derived.
    const streamOut = makeLineWriter(false);
    engine.forwardChain(
      facts,
      frules,
      brules,
      (df) => {
        if (engine.getProofCommentsEnabled()) {
          engine.printExplanation(df, outPrefixes);
          console.log(rdfMode ? engine.tripleToRdfCompatible(df.fact, outPrefixes) : engine.tripleToN3(df.fact, outPrefixes));
          console.log();
        } else {
          streamOut.write(rdfMode ? engine.tripleToRdfCompatible(df.fact, outPrefixes) : engine.tripleToN3(df.fact, outPrefixes));
        }
      },
      // The callback has already printed each triple and the return value is
      // discarded, so retaining a record per derived fact serves nothing —
      // streaming mode should be flat in output size, not just in latency.
      { captureExplanations: engine.getProofCommentsEnabled(), collectDerived: false, prefixes: outPrefixes },
    );
    return;
  }

  // Default (non-streaming):
  // - without log:query: derive everything first, then print only newly derived facts
  // - with log:query: derive everything first, then print only unique instantiated
  //   conclusion triples from the log:query directives.
  let derived = [];
  let outTriples = [];
  let outDerived = [];

  if (hasQueries) {
    const res = engine.forwardChainAndCollectLogQueryConclusions(facts, frules, brules, qrules, null, { captureExplanations: engine.getProofCommentsEnabled(), prefixes });
    derived = res.derived;
    outTriples = res.queryTriples;
    outDerived = res.queryDerived;
  } else {
    const skipDerivedCollection = mayAutoRenderOutputStrings && !engine.getProofCommentsEnabled();
    derived = engine.forwardChain(facts, frules, brules, null, {
      captureExplanations: engine.getProofCommentsEnabled(),
      collectDerived: !skipDerivedCollection,
      prefixes,
    });
    outDerived = derived;
    outTriples = skipDerivedCollection ? [] : derived.map((df) => df.fact);
  }

  const renderedOutputTriples = hasQueries ? outTriples : facts;
  if (factsContainOutputStrings(renderedOutputTriples)) {
    process.stdout.write(engine.collectOutputStringsFromFacts(renderedOutputTriples, prefixes));
    return;
  }

  if (engine.getProofCommentsEnabled()) {
    process.stdout.write(engine.renderProofDocument(outDerived, derived.concat(outDerived || []), triples, prefixes, brules, frules.concat(qrules || [])));
    return;
  }

  let bodyText = '';
  if (rdfMode && !engine.getProofCommentsEnabled()) {
    bodyText = outTriples.map((tr) => engine.tripleToRdfCompatible(tr, prefixes)).join('\n');
  } else if (hasQueries && !engine.getProofCommentsEnabled()) {
    // In log:query mode, when proof comments are disabled, pretty-print blank-node
    // shaped outputs as Turtle property lists ("[ ... ] .") for readability.
    bodyText = engine.prettyPrintQueryTriples(outTriples, prefixes);
  }

  let usedPrefixes = prefixes.prefixesUsedForOutput(outTriples);
  if (rdfMode && bodyText) {
    usedPrefixes = usedPrefixes.filter(([pfx]) => pfx === '' || bodyText.includes(pfx + ':'));
  }

  if (rdfMode && bodyText.includes('<<(')) {
    console.log('VERSION "1.2"');
    console.log();
  }

  for (const [pfx, base] of usedPrefixes) {
    if (pfx === '') console.log(`@prefix : <${base}> .`);
    else console.log(`@prefix ${pfx}: <${base}> .`);
  }
  if (outTriples.length && usedPrefixes.length) console.log();

  if (bodyText) {
    process.stdout.write(String(bodyText).replace(/\s*$/g, '') + '\n');
    return;
  }

  // Proof mode interleaves printExplanation's own writes with each triple, so it
  // keeps writing straight through; only the plain path buffers.
  if (engine.getProofCommentsEnabled()) {
    for (const df of outDerived) {
      engine.printExplanation(df, prefixes);
      console.log(rdfMode ? engine.tripleToRdfCompatible(df.fact, prefixes) : engine.tripleToN3(df.fact, prefixes));
      console.log();
    }
    return;
  }

  const out = makeLineWriter(true);
  for (const df of outDerived) {
    out.write(rdfMode ? engine.tripleToRdfCompatible(df.fact, prefixes) : engine.tripleToN3(df.fact, prefixes));
  }
  out.flush();
}

module.exports = { main, formatN3SyntaxError };

  };
  __modules["lib/deref.js"] = function(require, module, exports){
/**
 * Eyeling Reasoner — deref
 *
 * Synchronous dereferencing + parsing support for log:content / log:semantics.
 * Includes small in-memory caches and optional HTTPS enforcement.
 */

'use strict';

// Dereferencing + parsing support for log:content / log:semantics.
// This is intentionally synchronous to keep the core engine synchronous.
// In browsers/workers, dereferencing uses synchronous XHR (subject to CORS).

const { LOG_NS, GraphTerm, Triple, internIri, internLiteral } = require('./prelude');

const { lex } = require('./lexer');
const { Parser } = require('./parser');

// -----------------------------------------------------------------------------
// Offline fixtures
// -----------------------------------------------------------------------------
// Some bundled examples (e.g. examples/reaching-out.n3) dereference well-known
// W3C resources. To keep the test suite runnable offline (CI, air-gapped
// environments), we ship a tiny set of built-in fixtures.
//
// IMPORTANT: keys must be *document* IRIs (no fragment).

const __OFFLINE_FIXTURES = new Map([
  [
    'https://www.w3.org/2000/10/swap/test/s1.n3',
    // Exact content of https://www.w3.org/2000/10/swap/test/s1.n3
    // (kept byte-for-byte stable to match examples/output/reaching-out.n3)
    [
      '# Schema for test data',
      '#',
      '# This is only ',
      '@prefix daml: <http://www.daml.org/2001/03/daml+oil#> .',
      '@prefix mech: <#> .',
      '',
      '@prefix : <#> .',
      '',
      ':includes a daml:TransitiveProperty .',
      '',
      ':partOf a daml:TransitiveProperty; daml:inverseOf :includes .',
      '',
      ':dependsOn a daml:TransitiveProperty ;',
      '      daml:hasSubProperty  :includes .   # Real name of subproperty?',
      '',
      '',
      '',
      '',
      '',
    ].join('\n'),
  ],
  // Also accept the http:// form when --enforce-https is disabled.
  [
    'http://www.w3.org/2000/10/swap/test/s1.n3',
    [
      '# Schema for test data',
      '#',
      '# This is only ',
      '@prefix daml: <http://www.daml.org/2001/03/daml+oil#> .',
      '@prefix mech: <#> .',
      '',
      '@prefix : <#> .',
      '',
      ':includes a daml:TransitiveProperty .',
      '',
      ':partOf a daml:TransitiveProperty; daml:inverseOf :includes .',
      '',
      ':dependsOn a daml:TransitiveProperty ;',
      '      daml:hasSubProperty  :includes .   # Real name of subproperty?',
      '',
      '',
      '',
      '',
      '',
    ].join('\n'),
  ],
  // (Duplicate key removed; the entry above already covers http://.)
]);

// Larger example programs sometimes dereference files that are shipped inside
// this package (e.g. examples/shacl-conforms.n3). To keep these examples
// runnable offline, mirror a small set of well-known HTTP(S) document IRIs to
// local files.
//
// IMPORTANT: keys must be *document* IRIs (no fragment).
// Values are repo-relative paths from the package root.
const __OFFLINE_LOCAL_MIRRORS = new Map([
  [
    'https://eyereasoner.github.io/eyeling/examples/eventual-interoperability-interaction-patterns.n3',
    'examples/eventual-interoperability-interaction-patterns.n3',
  ],
  [
    'http://eyereasoner.github.io/eyeling/examples/eventual-interoperability-interaction-patterns.n3',
    'examples/eventual-interoperability-interaction-patterns.n3',
  ],
]);

function __offlineFixtureTextForKey(key) {
  if (__OFFLINE_FIXTURES.has(key)) return __OFFLINE_FIXTURES.get(key);
  const rel = __OFFLINE_LOCAL_MIRRORS.get(key);
  if (!rel || !__IS_NODE) return null;
  try {
    const path = require('path');
    // In the source tree, deref.js lives in lib/, so the package root is one
    // directory up. In the bundled CLI (eyeling.js), __dirname is the package
    // root. Try both layouts.
    const abs1 = path.join(__dirname, '..', rel);
    const t1 = __readFileText(abs1);
    if (typeof t1 === 'string') return t1;

    const abs2 = path.join(__dirname, rel);
    const t2 = __readFileText(abs2);
    if (typeof t2 === 'string') return t2;

    return null;
  } catch {
    return null;
  }
}

// -----------------------------------------------------------------------------
// Caches (module-level)
// -----------------------------------------------------------------------------
// Key is the dereferenced document IRI *without* fragment.
const __logContentCache = new Map(); // iri -> string | null (null means fetch/read failed)
const __logSemanticsCache = new Map(); // iri -> GraphTerm | null (null means parse failed)
const __logSemanticsOrErrorCache = new Map(); // iri -> Term (GraphTerm | Literal) for log:semanticsOrError

// When enabled, force http:// IRIs to be dereferenced as https://
// (CLI: --enforce-https, API: reasonStream({ enforceHttps: true })).
let enforceHttpsEnabled = false;

function getEnforceHttpsEnabled() {
  return enforceHttpsEnabled;
}

function setEnforceHttpsEnabled(v) {
  enforceHttpsEnabled = !!v;
}

function __maybeEnforceHttps(iri) {
  if (!enforceHttpsEnabled) return iri;
  return typeof iri === 'string' && iri.startsWith('http://') ? 'https://' + iri.slice('http://'.length) : iri;
}

// Environment detection (Node vs Browser/Worker).
const __IS_NODE = typeof process !== 'undefined' && !!(process.versions && process.versions.node);

function __hasXmlHttpRequest() {
  return typeof XMLHttpRequest !== 'undefined';
}

function __resolveBrowserUrl(ref) {
  if (!ref) return ref;
  // If already absolute, keep as-is.
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(ref)) return ref;
  const base =
    (typeof document !== 'undefined' && document.baseURI) || (typeof location !== 'undefined' && location.href) || '';
  try {
    return new URL(ref, base).toString();
  } catch {
    return ref;
  }
}

function __fetchHttpTextSyncBrowser(url) {
  if (!__hasXmlHttpRequest()) return null;
  try {
    const xhr = new XMLHttpRequest();
    xhr.open('GET', url, false); // synchronous
    try {
      xhr.setRequestHeader(
        'Accept',
        'text/n3, text/turtle, application/n-triples, application/n-quads, text/plain;q=0.1, */*;q=0.01',
      );
    } catch {
      // Some environments restrict setting headers (ignore).
    }
    xhr.send(null);
    const sc = xhr.status || 0;
    if (sc < 200 || sc >= 300) return null;
    return xhr.responseText;
  } catch {
    return null;
  }
}

function normalizeDerefIri(iriNoFrag) {
  // In Node, treat non-http as local path; leave as-is.
  if (__IS_NODE) return __maybeEnforceHttps(iriNoFrag);
  // In browsers/workers, resolve relative references against the page URL.
  return __maybeEnforceHttps(__resolveBrowserUrl(iriNoFrag));
}

function stripFragment(iri) {
  const i = iri.indexOf('#');
  return i >= 0 ? iri.slice(0, i) : iri;
}

function __isHttpIri(iri) {
  return typeof iri === 'string' && (iri.startsWith('http://') || iri.startsWith('https://'));
}

function __isFileIri(iri) {
  return typeof iri === 'string' && iri.startsWith('file://');
}

function __fileIriToPath(fileIri) {
  // Basic file:// URI decoding. Handles file:///abs/path and file://localhost/abs/path.
  try {
    const u = new URL(fileIri);
    return decodeURIComponent(u.pathname);
  } catch {
    return decodeURIComponent(fileIri.replace(/^file:\/\//, ''));
  }
}

function __readFileText(pathOrFileIri) {
  if (!__IS_NODE) return null;
  const fs = require('fs');
  let path = pathOrFileIri;
  if (__isFileIri(pathOrFileIri)) path = __fileIriToPath(pathOrFileIri);
  try {
    return fs.readFileSync(path, { encoding: 'utf8' });
  } catch {
    return null;
  }
}

function __fetchHttpTextViaSubprocess(url) {
  if (!__IS_NODE) return null;
  const cp = require('child_process');
  // Use a subprocess so this code remains synchronous without rewriting the whole reasoner to async.
  const script = `
    const enforceHttps = ${enforceHttpsEnabled ? 'true' : 'false'};
    const url = process.argv[1];
    const maxRedirects = 10;
    function norm(u) {
      if (enforceHttps && typeof u === 'string' && u.startsWith('http://')) {
        return 'https://' + u.slice('http://'.length);
      }
      return u;
    }
    function get(u, n) {
      u = norm(u);
      if (n > maxRedirects) { console.error('Too many redirects'); process.exit(3); }
      let mod;
      if (u.startsWith('https://')) mod = require('https');
      else if (u.startsWith('http://')) mod = require('http');
      else { console.error('Not http(s)'); process.exit(2); }

      const { URL } = require('url');
      const uu = new URL(u);
      const opts = {
        protocol: uu.protocol,
        hostname: uu.hostname,
        port: uu.port || undefined,
        path: uu.pathname + uu.search,
        headers: {
          'accept': 'text/n3, text/turtle, application/n-triples, application/n-quads, text/plain;q=0.1, */*;q=0.01',
          // Ask for an uncompressed response when possible; some servers send
          // compressed bodies that are not valid UTF-8 text for the parser.
          // We still handle common encodings below if they are returned anyway.
          'accept-encoding': 'identity',
          'user-agent': 'eyeling-log-builtins'
        }
      };
      const req = mod.request(opts, (res) => {
        const sc = res.statusCode || 0;
        if (sc >= 300 && sc < 400 && res.headers && res.headers.location) {
          let next = new URL(res.headers.location, u).toString();
          next = norm(next);
          res.resume();
          return get(next, n + 1);
        }
        if (sc < 200 || sc >= 300) {
          res.resume();
          console.error('HTTP status ' + sc);
          process.exit(4);
        }
        const chunks = [];
        res.on('data', (c) => { chunks.push(c); });
        res.on('end', () => {
          try {
            const { Buffer } = require('buffer');
            const zlib = require('zlib');
            const buf = Buffer.concat(chunks);
            const enc = ((res.headers && res.headers['content-encoding']) || '').toString().toLowerCase();
            let out = buf;
            if (enc.includes('gzip')) out = zlib.gunzipSync(buf);
            else if (enc.includes('deflate')) out = zlib.inflateSync(buf);
            else if (enc.includes('br')) out = zlib.brotliDecompressSync(buf);
            process.stdout.write(out.toString('utf8'));
          } catch (e) {
            // Best-effort fallback: treat as UTF-8.
            try {
              const { Buffer } = require('buffer');
              process.stdout.write(Buffer.concat(chunks).toString('utf8'));
            } catch {
              process.exit(6);
            }
          }
        });
      });
      req.on('error', (e) => { console.error(e && e.message ? e.message : String(e)); process.exit(5); });
      req.end();
    }
    get(url, 0);
  `;
  const r = cp.spawnSync(process.execPath, ['-e', script, url], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  if (r.status !== 0) return null;
  return r.stdout;
}

function derefTextSync(iriNoFrag) {
  const norm = normalizeDerefIri(iriNoFrag);
  const key = typeof norm === 'string' && norm ? norm : iriNoFrag;

  if (__logContentCache.has(key)) return __logContentCache.get(key);

  // Offline fixtures (before attempting network / filesystem access).
  // This keeps bundled examples deterministic even without Internet access.
  const __fixtureTxt = __offlineFixtureTextForKey(key);
  if (__fixtureTxt !== null && typeof __fixtureTxt !== 'undefined') {
    __logContentCache.set(key, __fixtureTxt);
    return __fixtureTxt;
  }

  let text = null;

  if (__IS_NODE) {
    if (__isHttpIri(key)) {
      text = __fetchHttpTextViaSubprocess(key);
    } else {
      // Treat any non-http(s) IRI as a local path (including file://), for basic usability.
      text = __readFileText(key);
    }
  } else {
    // Browser / Worker: we can only dereference over HTTP(S), and it must pass CORS.
    const url = typeof norm === 'string' && norm ? norm : key;
    if (__isHttpIri(url)) text = __fetchHttpTextSyncBrowser(url);
  }

  __logContentCache.set(key, text);
  return text;
}

const __IMPLIES_PRED = internIri(LOG_NS + 'implies');
const __IMPLIED_BY_PRED = internIri(LOG_NS + 'impliedBy');

function parseSemanticsToFormula(text, baseIri) {
  const toks = lex(text);
  const parser = new Parser(toks);
  if (typeof baseIri === 'string' && baseIri) parser.prefixes.setBase(baseIri);

  const [, triples, frules, brules] = parser.parseDocument();

  const all = triples.slice();

  // Represent top-level => / <= rules as triples between formula terms,
  // so the returned formula can include them.
  for (const r of frules) {
    const concTerm = r.isFuse ? internLiteral('false') : new GraphTerm(r.conclusion);
    all.push(new Triple(new GraphTerm(r.premise), __IMPLIES_PRED, concTerm));
  }
  for (const r of brules) {
    all.push(new Triple(new GraphTerm(r.conclusion), __IMPLIED_BY_PRED, new GraphTerm(r.premise)));
  }

  return new GraphTerm(all);
}

function derefSemanticsSync(iriNoFrag) {
  const norm = normalizeDerefIri(iriNoFrag);
  const key = typeof norm === 'string' && norm ? norm : iriNoFrag;
  if (__logSemanticsCache.has(key)) return __logSemanticsCache.get(key);

  const text = derefTextSync(iriNoFrag);
  if (typeof text !== 'string') {
    __logSemanticsCache.set(key, null);
    return null;
  }
  try {
    const baseIri = typeof key === 'string' && key ? key : iriNoFrag;
    const formula = parseSemanticsToFormula(text, baseIri);
    __logSemanticsCache.set(key, formula);
    return formula;
  } catch {
    __logSemanticsCache.set(key, null);
    return null;
  }
}

function __makeStringLiteral(str) {
  return internLiteral(JSON.stringify(str));
}

function derefSemanticsOrError(iriNoFrag) {
  const norm = normalizeDerefIri(iriNoFrag);
  const key = typeof norm === 'string' && norm ? norm : iriNoFrag;

  if (__logSemanticsOrErrorCache.has(key)) return __logSemanticsOrErrorCache.get(key);

  let term = null;

  // If we already successfully computed log:semantics, reuse it.
  const formula = derefSemanticsSync(iriNoFrag);

  if (formula instanceof GraphTerm) {
    term = formula;
  } else {
    // Try to get an informative error.
    const txt = derefTextSync(iriNoFrag);
    if (typeof txt !== 'string') {
      term = __makeStringLiteral(`error(dereference_failed,${iriNoFrag})`);
    } else {
      try {
        const baseIri = typeof key === 'string' && key ? key : iriNoFrag;
        term = parseSemanticsToFormula(txt, baseIri);
        // Keep the semantics cache consistent.
        __logSemanticsCache.set(key, term);
      } catch (e) {
        const msg = e && e.message ? e.message : String(e);
        term = __makeStringLiteral(`error(parse_error,${msg})`);
      }
    }
  }

  __logSemanticsOrErrorCache.set(key, term);
  return term;
}

module.exports = {
  // flags
  getEnforceHttpsEnabled,
  setEnforceHttpsEnabled,

  // helpers
  stripFragment,
  normalizeDerefIri,

  // deref + parse
  derefTextSync,
  derefSemanticsSync,
  derefSemanticsOrError,
  parseSemanticsToFormula,

  // caches (exposed for tests/debugging if needed)
  __logContentCache,
  __logSemanticsCache,
  __logSemanticsOrErrorCache,
};

  };
  __modules["lib/engine.js"] = function(require, module, exports){
/**
 * Eyeling Reasoner — engine
 *
 * Core inference engine: unification, forward/backward chaining, builtin evaluation,
 * and proof/explanation bookkeeping. This module intentionally stays cohesive.
 */

'use strict';

const {
  RDF_NS,
  XSD_NS,
  MATH_NS,
  LOG_NS,
  SKOLEM_NS,
  MAX_LITERAL_TID_LEN,
  normalizeLiteralForTid,
  Literal,
  Iri,
  Var,
  Blank,
  ListTerm,
  OpenListTerm,
  GraphTerm,
  Triple,
  Rule,
  DerivedFact,
  varsInRule,
  internIri,
  collectBlankLabelsInTriples,
  copyQuotedGraphMetadata,
  literalParts,
} = require('./prelude');

// Inference fuses use sysexits.h EX_DATAERR (65): input/rules made a
// forbidden condition provable, rather than a generic usage/runtime error.
const INFERENCE_FUSE_EXIT_CODE = 65;

// sysexits' EX_TEMPFAIL: the reasoner stopped at a limit of its own rather than
// being killed, so a caller can tell "did not finish" from "crashed".
const SEARCH_LIMIT_EXIT_CODE = 75;

// A backward proof that does not terminate grows the search stack until V8
// aborts on an out-of-memory, which is not catchable and says nothing useful.
// Frame depth is the right thing to bound: it separates the two cases cleanly.
// Measured over examples/, the deepest terminating proof is fibonacci at ~99k
// frames, while a saturating forward run over 50k facts peaks at 3 — the depth
// tracks the length of the resolution chain, not the size of the workload.
const DEFAULT_MAX_SEARCH_FRAMES = 1000000;

// In N3/Turtle, rdf:nil is the canonical IRI for the empty RDF list.
// Eyeling represents list literals with ListTerm; ensure rdf:nil unifies with ().
const RDF_NIL_IRI = RDF_NS + 'nil';
const EMPTY_LIST_TERM = new ListTerm([]);

const LOG_COLLECT_ALL_IN_IRI = LOG_NS + 'collectAllIn';
const LOG_FOR_ALL_IN_IRI = LOG_NS + 'forAllIn';
const LOG_INCLUDES_IRI = LOG_NS + 'includes';
const LOG_NOT_INCLUDES_IRI = LOG_NS + 'notIncludes';
const LOG_MEMOIZE_IRI = LOG_NS + 'memoize';
const LOG_IMPLIES_IRI = LOG_NS + 'implies';
const LOG_IMPLIED_BY_IRI = LOG_NS + 'impliedBy';

const MATH_BUILTINS_SATISFIABLE_WHEN_FULLY_UNBOUND = new Set([
  MATH_NS + 'sin',
  MATH_NS + 'cos',
  MATH_NS + 'tan',
  MATH_NS + 'asin',
  MATH_NS + 'acos',
  MATH_NS + 'atan',
  MATH_NS + 'sinh',
  MATH_NS + 'cosh',
  MATH_NS + 'tanh',
  MATH_NS + 'degrees',
  MATH_NS + 'negation',
]);

const { lex, N3SyntaxError } = require('./lexer');
const { Parser } = require('./parser');
const { liftBlankRuleVars } = require('./rules');
const { parseN3SourceList, parseN3Text } = require('./multisource');

const {
  makeBuiltins,
  registerBuiltin,
  unregisterBuiltin,
  registerBuiltinModule,
  loadBuiltinModule,
  listBuiltinIris,
  // helpers used by engine core
  parseBooleanLiteralInfo,
  parseNumericLiteralInfo,
  // numeric helpers used by engine unification / equality
  parseXsdDecimalToBigIntScale,
  pow10n,
  literalsEquivalentAsXsdString,
  materializeRdfLists,
  // used by backward chaining
  standardizeRule,
} = require('./builtins');

const { makeExplain } = require('./explain');

const {
  termToN3,
  tripleToN3,
  prettyPrintQueryTriples,
  tripleToRdfCompatible,
} = require('./printing');
const {
  getDataFactory,
  internalTripleToRdfJsQuads,
  normalizeParsedReasonerInputSync,
  normalizeParsedReasonerInputAsync,
  normalizeReasonerInputSync,
  normalizeReasonerInputAsync,
} = require('./rdfjs');

const trace = require('./trace');
const { deterministicSkolemIdFromKey } = require('./skolem');

const deref = require('./deref');
const { createFactStore, collectStore, MemoryFactStore, PersistentFactStore, tripleToStoreKey } = require('./store');

const hasOwn = Object.prototype.hasOwnProperty;

function __emptySubst() {
  return Object.create(null);
}

function __cloneSubst(subst) {
  if (!subst) return __emptySubst();
  const out = Object.create(null);
  for (const k in subst) {
    if (hasOwn.call(subst, k)) out[k] = subst[k];
  }
  return out;
}

function __defineHidden(obj, name, value, writable) {
  Object.defineProperty(obj, name, { value, enumerable: false, writable, configurable: true });
}

function __defineHiddenValue(obj, name, value) {
  __defineHidden(obj, name, value, false);
}

function __defineHiddenWritable(obj, name, value) {
  __defineHidden(obj, name, value, true);
}

function __setHiddenWritable(obj, name, value) {
  if (hasOwn.call(obj, name)) obj[name] = value;
  else __defineHiddenWritable(obj, name, value);
}

const FACT_INDEX_ARRAY_FIELDS = ['__varPred', '__varPredNonFastS', '__varPredNonFastO'];
const FACT_INDEX_ARRAY_MAP_FIELDS = ['__byPred', '__byPNonFastS', '__byPNonFastO', '__varPredPS', '__varPredPO'];
const FACT_INDEX_NESTED_ARRAY_MAP_FIELDS = ['__byPS', '__byPO'];
const FACT_INDEX_PSO_FIELDS = ['__byPSO'];
const FACT_INDEX_MAP_FIELDS = FACT_INDEX_ARRAY_MAP_FIELDS.concat(FACT_INDEX_NESTED_ARRAY_MAP_FIELDS, FACT_INDEX_PSO_FIELDS);
const FACT_INDEX_REQUIRED_FIELDS = FACT_INDEX_ARRAY_FIELDS.concat(FACT_INDEX_MAP_FIELDS, ['__deepListS']);
const FACT_INDEX_ALL_FIELDS = FACT_INDEX_REQUIRED_FIELDS;

let version = 'dev';
try {
  // Node: keep package.json version if available
  if (typeof require === 'function') version = require('./package.json').version || version;
} catch {}

let nodeCrypto = null;
try {
  // Node: crypto available
  if (typeof require === 'function') nodeCrypto = require('crypto');
} catch {}
// For a single reasoning run, this maps a canonical representation
// of the subject term in log:skolem to a Skolem IRI.
const skolemCache = new Map();

// log:skolem run salt and mode.
//
// Desired behavior:
//   - Within one reasoning run: same subject -> same Skolem IRI.
//   - Across reasoning runs (default): same subject -> different Skolem IRI.
//   - Optional legacy mode: stable across runs (CLI: --deterministic-skolem).
let deterministicSkolemAcrossRuns = false;
let skolemRunDepth = 0;
let skolemRunSalt = null;

function makeSkolemRunSalt() {
  // Prefer WebCrypto if present (browser/worker)
  try {
    const g = typeof globalThis !== 'undefined' ? globalThis : null;
    if (g && g.crypto) {
      if (typeof g.crypto.randomUUID === 'function') return g.crypto.randomUUID();
      if (typeof g.crypto.getRandomValues === 'function') {
        const a = new Uint8Array(16);
        g.crypto.getRandomValues(a);
        return Array.from(a)
          .map((b) => b.toString(16).padStart(2, '0'))
          .join('');
      }
    }
  } catch {}

  // Node.js crypto
  try {
    if (nodeCrypto) {
      if (typeof nodeCrypto.randomUUID === 'function') return nodeCrypto.randomUUID();
      if (typeof nodeCrypto.randomBytes === 'function') return nodeCrypto.randomBytes(16).toString('hex');
    }
  } catch {}

  // Last-resort fallback (not cryptographically strong)
  return (
    Date.now().toString(16) + '-' + Math.random().toString(16).slice(2) + '-' + Math.random().toString(16).slice(2)
  );
}

function enterReasoningRun() {
  skolemRunDepth += 1;
  if (skolemRunDepth === 1) {
    skolemCache.clear();
    skolemRunSalt = deterministicSkolemAcrossRuns ? '' : makeSkolemRunSalt();
  }
}

function exitReasoningRun() {
  if (skolemRunDepth > 0) skolemRunDepth -= 1;
  if (skolemRunDepth === 0) {
    // Clear the salt so a future top-level run gets a fresh one (default mode).
    skolemRunSalt = null;
  }
}

function skolemIdForKey(key) {
  if (deterministicSkolemAcrossRuns) return deterministicSkolemIdFromKey(key);
  // Ensure we have a run salt even if log:skolem is invoked outside forwardChain().
  if (skolemRunSalt === null) {
    skolemCache.clear();
    skolemRunSalt = makeSkolemRunSalt();
  }
  return deterministicSkolemIdFromKey(skolemRunSalt + '|' + key);
}

function getDeterministicSkolemEnabled() {
  return deterministicSkolemAcrossRuns;
}

function setDeterministicSkolemEnabled(v) {
  deterministicSkolemAcrossRuns = !!v;
  // Reset per-run state so the new mode takes effect immediately for the next run.
  if (skolemRunDepth === 0) {
    skolemRunSalt = null;
    skolemCache.clear();
  }
}

// -----------------------------------------------------------------------------
// Structural checks
// -----------------------------------------------------------------------------
// "Strict ground" means the term contains no variables *anywhere*, even inside
// quoted formulas. This can be used to cache rule properties safely.
function __isStrictGroundTerm(t) {
  if (t instanceof Var) return false;
  if (t instanceof Blank) return false;
  if (t instanceof OpenListTerm) return false;

  if (t instanceof ListTerm) {
    for (const e of t.elems) if (!__isStrictGroundTerm(e)) return false;
    return true;
  }
  if (t instanceof GraphTerm) {
    for (const tr of t.triples) if (!__isStrictGroundTriple(tr)) return false;
    return true;
  }
  return true; // Iri/Literal and any other atomic terms
}

function __isStrictGroundTriple(tr) {
  return __isStrictGroundTerm(tr.s) && __isStrictGroundTerm(tr.p) && __isStrictGroundTerm(tr.o);
}

// -----------------------------------------------------------------------------
// Rule identity / firing keys
// -----------------------------------------------------------------------------
// Used to maintain O(1) membership sets for dynamically promoted rules, and to
// memoize per-firing head-blank skolemization.
//
// Important: variables and blank nodes *inside quoted formulas* are local to the
// formula. Canonicalize those labels by first occurrence so alpha-equivalent
// formulas (for example the repeated results of log:semantics after
// standardize-apart) get the same identity key. Keep top-level blank labels
// untouched so distinct existential witnesses in the global fact set do not
// collapse together.
function __keyFromTermForRuleIdentity(term) {
  const ctx = { quotedVar: new Map(), quotedBlank: new Map() };

  function canonQuotedVar(name) {
    let out = ctx.quotedVar.get(name);
    if (!out) {
      out = `v${ctx.quotedVar.size}`;
      ctx.quotedVar.set(name, out);
    }
    return out;
  }

  function canonQuotedBlank(label) {
    let out = ctx.quotedBlank.get(label);
    if (!out) {
      out = `b${ctx.quotedBlank.size}`;
      ctx.quotedBlank.set(label, out);
    }
    return out;
  }

  function enc(u, inQuotedFormula) {
    if (u instanceof Iri) return ['I', u.value];
    if (u instanceof Literal) return ['L', u.value];
    if (u instanceof Blank) return inQuotedFormula ? ['BQ', canonQuotedBlank(u.label)] : ['B', u.label];
    if (u instanceof Var) return inQuotedFormula ? ['VQ', canonQuotedVar(u.name)] : ['V', u.name];
    if (u instanceof ListTerm) return ['List', u.elems.map((e) => enc(e, inQuotedFormula))];
    if (u instanceof OpenListTerm) {
      return [
        'OpenList',
        u.prefix.map((e) => enc(e, inQuotedFormula)),
        inQuotedFormula ? ['TailVQ', canonQuotedVar(u.tailVar)] : ['TailV', u.tailVar],
      ];
    }
    if (u instanceof GraphTerm)
      return ['Graph', u.triples.map((tr) => [enc(tr.s, true), enc(tr.p, true), enc(tr.o, true)])];
    return ['Other', String(u)];
  }

  return JSON.stringify(enc(term, false));
}

function __ruleKey(isForward, isFuse, premise, conclusion, dynamicConclusionTerm /* optional */) {
  let out = (isForward ? 'F' : 'B') + (isFuse ? '!' : '') + '|P|';
  for (let i = 0; i < premise.length; i++) {
    const tr = premise[i];
    if (i) out += '\n';
    out +=
      __keyFromTermForRuleIdentity(tr.s) +
      '\t' +
      __keyFromTermForRuleIdentity(tr.p) +
      '\t' +
      __keyFromTermForRuleIdentity(tr.o);
  }
  out += '|C|';
  for (let i = 0; i < conclusion.length; i++) {
    const tr = conclusion[i];
    if (i) out += '\n';
    out +=
      __keyFromTermForRuleIdentity(tr.s) +
      '\t' +
      __keyFromTermForRuleIdentity(tr.p) +
      '\t' +
      __keyFromTermForRuleIdentity(tr.o);
  }
  if (dynamicConclusionTerm) {
    out += '|T|' + __keyFromTermForRuleIdentity(dynamicConclusionTerm);
  }
  return out;
}

function __firingKey(ruleIndex, instantiatedPremises) {
  // Deterministic key derived from the instantiated body (ground per substitution).
  let out = `R${ruleIndex}|`;
  for (let i = 0; i < instantiatedPremises.length; i++) {
    const tr = instantiatedPremises[i];
    if (i) out += '\n';
    out +=
      __keyFromTermForRuleIdentity(tr.s) +
      '\t' +
      __keyFromTermForRuleIdentity(tr.p) +
      '\t' +
      __keyFromTermForRuleIdentity(tr.o);
  }
  return out;
}

// -----------------------------------------------------------------------------
// Rule metadata helpers
// -----------------------------------------------------------------------------
function __ensureRuleKeySet(rules) {
  if (!hasOwn.call(rules, '__ruleKeySet')) {
    __defineHiddenValue(
      rules,
      '__ruleKeySet',
      new Set(
        rules.map((r) => __ruleKey(r.isForward, r.isFuse, r.premise, r.conclusion, r.__dynamicConclusionTerm || null)),
      ),
    );
  }
  return rules.__ruleKeySet;
}

function __computeHeadIsStrictGround(r) {
  if (r.isFuse) return false;
  // Dynamic heads depend on runtime bindings; treat as non-ground.
  if (r.__dynamicConclusionTerm) return false;
  if (r.__fromRulePromotion) return false;
  if (r.headBlankLabels && r.headBlankLabels.size) return false;
  for (const tr of r.conclusion) if (!__isStrictGroundTriple(tr)) return false;
  return true;
}

function __prepareForwardRule(r) {
  if (!hasOwn.call(r, '__scopedSkipInfo')) {
    const info = __computeForwardRuleScopedSkipInfo(r);
    __defineHiddenValue(r, '__scopedSkipInfo', info);
  }
  if (!hasOwn.call(r, '__headIsStrictGround')) {
    __defineHiddenValue(r, '__headIsStrictGround', __computeHeadIsStrictGround(r));
  }
  if (!hasOwn.call(r, '__needsForwardSkipCheck')) {
    __defineHiddenValue(r, '__needsForwardSkipCheck', !!(r.__headIsStrictGround || (r.__scopedSkipInfo && r.__scopedSkipInfo.needsSnap)));
  }
}

function __graphTriplesOrTrue(term) {
  if (term instanceof GraphTerm) return term.triples;
  if (term instanceof Literal && term.value === 'true') return [];
  return null;
}

// -----------------------------------------------------------------------------
// Scoped-closure helpers (log:* builtins)
// -----------------------------------------------------------------------------
// Parse a 'naturalPriority' used by log:* scoped-closure builtins (e.g., log:collectAllIn).
// Accept non-negative integral numeric literals; return null if not parseable.
function __logNaturalPriorityFromTerm(t) {
  if (!(t instanceof Literal)) return null;
  const info = parseNumericLiteralInfo(t);
  if (!info) return null;

  if (info.kind === 'integer') {
    const bi = info.value; // BigInt
    if (bi < 0n) return null;
    // clamp to MAX_SAFE_INTEGER (priorities are expected to be small)
    const max = BigInt(Number.MAX_SAFE_INTEGER);
    return Number(bi > max ? max : bi);
  }

  if (info.kind === 'decimal') {
    const n = info.value; // number
    if (!Number.isFinite(n)) return null;
    if (Math.floor(n) !== n) return null;
    if (n < 0) return null;
    return n;
  }

  return null;
}

function __computeMaxScopedClosurePriorityNeeded(forwardRules, backRules) {
  let maxP = 0;

  function bumpMaxPriority(term) {
    if (term instanceof GraphTerm) return;
    if (term instanceof Var) {
      if (maxP < 1) maxP = 1;
      return;
    }
    const p0 = __logNaturalPriorityFromTerm(term);
    const priority = p0 !== null ? p0 : 1;
    if (priority > maxP) maxP = priority;
  }

  function scanTriple(tr) {
    if (!(tr && tr.p instanceof Iri)) return;
    const pv = tr.p.value;

    // log:collectAllIn / log:forAllIn use the object position for the priority.
    if (pv === LOG_COLLECT_ALL_IN_IRI || pv === LOG_FOR_ALL_IN_IRI) {
      bumpMaxPriority(tr.o);
      return;
    }

    // log:includes / log:notIncludes use the subject position for the priority.
    if (pv === LOG_INCLUDES_IRI || pv === LOG_NOT_INCLUDES_IRI) bumpMaxPriority(tr.s);
  }

  for (const r of forwardRules) {
    for (const tr of r.premise) scanTriple(tr);
  }
  for (const r of backRules) {
    for (const tr of r.premise) scanTriple(tr);
  }
  return maxP;
}


function __varOccursElsewhereInPremise(premise, name, idx, field) {
  for (let i = 0; i < premise.length; i++) {
    const tr = premise[i];
    if (!(tr && tr.s && tr.p && tr.o)) continue;

    // Skip the specific scope/priority occurrence we are analyzing.
    if (!(i === idx && field === 's') && containsVarTerm(tr.s, name)) return true;
    if (!(i === idx && field === 'p') && containsVarTerm(tr.p, name)) return true;
    if (!(i === idx && field === 'o') && containsVarTerm(tr.o, name)) return true;
  }
  return false;
}

function __scopedPriorityForTerm(t) {
  if (t instanceof GraphTerm) return 0;
  const p0 = __logNaturalPriorityFromTerm(t);
  return p0 !== null && p0 >= 1 ? p0 : 1;
}

function __pushScopedQueryTriplesFromGraph(term, out) {
  if (!(term instanceof GraphTerm)) return;
  for (const tr of term.triples) out.push(tr);
}

function __analyzeForwardRuleScopedUse(rule) {
  const out = {
    needsSnap: false,
    baseLevel: 0,
    scopedQueryTriples: [],
    positiveQueryTriples: [],
  };

  if (!rule || !Array.isArray(rule.premise)) return out;

  for (let i = 0; i < rule.premise.length; i++) {
    const tr = rule.premise[i];
    if (!(tr && tr.s && tr.p && tr.o)) continue;
    if (!(tr.p instanceof Iri)) {
      out.positiveQueryTriples.push(tr);
      continue;
    }
    const pv = tr.p.value;

    if (pv === LOG_INCLUDES_IRI || pv === LOG_NOT_INCLUDES_IRI) {
      // Explicit quoted scopes are local formulas, not snapshots of the global closure.
      if (tr.s instanceof GraphTerm) continue;

      // A scope variable that is bound by another premise may become an explicit GraphTerm.
      // Still, if it remains unbound at runtime the builtin treats it as priority 1.
      // We therefore record the scoped use, but only use quoted object triples for
      // dependency analysis; variables inside the quoted object do not bind the scope.
      out.needsSnap = true;
      out.baseLevel = Math.max(out.baseLevel, __scopedPriorityForTerm(tr.s));
      __pushScopedQueryTriplesFromGraph(tr.o, out.scopedQueryTriples);
      continue;
    }

    if (pv === LOG_COLLECT_ALL_IN_IRI) {
      if (tr.o instanceof GraphTerm) continue;

      out.needsSnap = true;
      out.baseLevel = Math.max(out.baseLevel, __scopedPriorityForTerm(tr.o));
      if (tr.s instanceof ListTerm && tr.s.elems.length === 3) {
        __pushScopedQueryTriplesFromGraph(tr.s.elems[1], out.scopedQueryTriples);
      }
      continue;
    }

    if (pv === LOG_FOR_ALL_IN_IRI) {
      if (tr.o instanceof GraphTerm) continue;

      out.needsSnap = true;
      out.baseLevel = Math.max(out.baseLevel, __scopedPriorityForTerm(tr.o));
      if (tr.s instanceof ListTerm && tr.s.elems.length === 2) {
        __pushScopedQueryTriplesFromGraph(tr.s.elems[0], out.scopedQueryTriples);
        __pushScopedQueryTriplesFromGraph(tr.s.elems[1], out.scopedQueryTriples);
      }
      continue;
    }

    // Ordinary rule-body goals are monotone dependencies. A rule consuming
    // facts produced in a delayed stratum must participate in that stratum too,
    // so downstream scoped queries can be placed after the complete monotone
    // closure rather than after only the first scoped producer.
    out.positiveQueryTriples.push(tr);
  }

  return out;
}

function __triplePatternsMayOverlap(a, b) {
  return unifyTriple(a, b, __emptySubst()) !== null || unifyTriple(b, a, __emptySubst()) !== null;
}

function __ruleConclusionsMayFeedQueries(producer, queryTriples) {
  if (!queryTriples || queryTriples.length === 0) return false;

  // Dynamic conclusions are only known after a proof solution. Conservatively
  // assume they can feed any query.
  if (producer && producer.__dynamicConclusionTerm) return true;

  if (!producer || !Array.isArray(producer.conclusion) || producer.conclusion.length === 0) return false;
  for (const q of queryTriples) {
    for (const h of producer.conclusion) {
      if (__triplePatternsMayOverlap(q, h)) return true;
    }
  }
  return false;
}

function __setForwardRuleScopedStratumInfo(rule, level, exactLevel = false) {
  const value =
    level > 0
      ? { needsSnap: true, requiredLevel: level, exactLevel: !!exactLevel }
      : { needsSnap: false, requiredLevel: 0, exactLevel: false };

  __setHiddenWritable(rule, '__scopedStratumInfo', value);
}

function __computeForwardRuleScopedStrata(forwardRules) {
  if (!Array.isArray(forwardRules) || forwardRules.length === 0) return 0;

  const metas = forwardRules.map((r) => __analyzeForwardRuleScopedUse(r));
  const baseLevels = metas.map((m) => (m.needsSnap ? Math.max(1, m.baseLevel || 1) : 0));

  // The common case has no global scoped query at all. Avoid building a rule
  // dependency graph (and especially pairwise rule comparisons) for ordinary
  // forward-chaining programs.
  if (!metas.some((m) => m.needsSnap)) {
    for (const rule of forwardRules) __setForwardRuleScopedStratumInfo(rule, 0);
    return 0;
  }

  // Edges point from a fact-producing rule to a consuming rule. Ordinary
  // premises have weight 0 (same stratum); queries against a frozen scope have
  // weight 1 (a strictly later snapshot).
  const edges = [];
  const adjacency = Array.from({ length: forwardRules.length }, () => []);
  const producersByPredicate = new Map();
  const wildcardProducers = new Set();
  for (let pi = 0; pi < forwardRules.length; pi++) {
    const producer = forwardRules[pi];
    if (producer.__dynamicConclusionTerm) wildcardProducers.add(pi);
    for (const head of producer.conclusion || []) {
      if (!(head.p instanceof Iri)) {
        wildcardProducers.add(pi);
        continue;
      }
      let bucket = producersByPredicate.get(head.p.value);
      if (!bucket) {
        bucket = [];
        producersByPredicate.set(head.p.value, bucket);
      }
      bucket.push(pi);
    }
  }

  for (let ci = 0; ci < forwardRules.length; ci++) {
    const weightsByProducer = new Map();
    function addDependencies(queryTriples, weight) {
      for (const query of queryTriples) {
        const candidates = query.p instanceof Iri
          ? [...(producersByPredicate.get(query.p.value) || []), ...wildcardProducers]
          : forwardRules.keys();
        for (const pi of candidates) {
          if (!__ruleConclusionsMayFeedQueries(forwardRules[pi], [query])) continue;
          const oldWeight = weightsByProducer.get(pi);
          if (oldWeight === undefined || weight > oldWeight) weightsByProducer.set(pi, weight);
        }
      }
    }
    addDependencies(metas[ci].positiveQueryTriples, 0);
    addDependencies(metas[ci].scopedQueryTriples, 1);
    for (const [pi, weight] of weightsByProducer) {
      const edge = { from: pi, to: ci, weight };
      edges.push(edge);
      adjacency[pi].push(edge);
    }
  }

  // Collapse dependency cycles. Positive-only cycles form one ordinary
  // fixpoint stratum. A cycle containing a scoped edge is not mathematically
  // stratifiable; serialize its rules in source order as a deterministic
  // operational fallback. This ensures competing absence tests do not all fire
  // against the same stale snapshot.
  const reverseAdjacency = Array.from({ length: forwardRules.length }, () => []);
  for (const edge of edges) reverseAdjacency[edge.to].push(edge.from);

  // Iterative Kosaraju traversal avoids overflowing the JavaScript call stack
  // on long rule-dependency chains.
  const visited = new Array(forwardRules.length).fill(false);
  const finishOrder = [];
  for (let start = 0; start < forwardRules.length; start++) {
    if (visited[start]) continue;
    visited[start] = true;
    const visitStack = [{ node: start, edgeIndex: 0 }];
    while (visitStack.length) {
      const frame = visitStack[visitStack.length - 1];
      if (frame.edgeIndex < adjacency[frame.node].length) {
        const next = adjacency[frame.node][frame.edgeIndex++].to;
        if (visited[next]) continue;
        visited[next] = true;
        visitStack.push({ node: next, edgeIndex: 0 });
        continue;
      }
      finishOrder.push(frame.node);
      visitStack.pop();
    }
  }

  const components = [];
  const componentOf = new Array(forwardRules.length).fill(-1);
  for (let i = finishOrder.length - 1; i >= 0; i--) {
    const start = finishOrder[i];
    if (componentOf[start] >= 0) continue;
    const componentIndex = components.length;
    const members = [];
    const collectStack = [start];
    componentOf[start] = componentIndex;
    while (collectStack.length) {
      const node = collectStack.pop();
      members.push(node);
      for (const previous of reverseAdjacency[node]) {
        if (componentOf[previous] >= 0) continue;
        componentOf[previous] = componentIndex;
        collectStack.push(previous);
      }
    }
    components.push(members);
  }

  const offsets = new Array(forwardRules.length).fill(0);
  const componentHasScopedCycle = new Array(components.length).fill(false);
  for (const edge of edges) {
    if (edge.weight > 0 && componentOf[edge.from] === componentOf[edge.to]) {
      componentHasScopedCycle[componentOf[edge.from]] = true;
    }
  }
  for (let comp = 0; comp < components.length; comp++) {
    const members = components[comp];
    if (!componentHasScopedCycle[comp]) continue;
    members.sort((a, b) => a - b);
    for (let i = 0; i < members.length; i++) offsets[members[i]] = i;
  }

  // The component graph is acyclic. Repeated relaxation is simple here and is
  // bounded by the number of components, while offsets retain deterministic
  // ordering inside an otherwise unstratifiable scoped cycle.
  const componentBases = new Array(components.length).fill(0);
  for (let node = 0; node < forwardRules.length; node++) {
    const comp = componentOf[node];
    componentBases[comp] = Math.max(componentBases[comp], baseLevels[node] - offsets[node]);
  }
  for (let pass = 0; pass < components.length; pass++) {
    let changed = false;
    for (const edge of edges) {
      const fromComp = componentOf[edge.from];
      const toComp = componentOf[edge.to];
      if (fromComp === toComp) continue;
      const needed = componentBases[fromComp] + offsets[edge.from] + edge.weight - offsets[edge.to];
      if (needed <= componentBases[toComp]) continue;
      componentBases[toComp] = needed;
      changed = true;
    }
    if (!changed) break;
  }

  const levels = forwardRules.map((_, i) => Math.max(0, componentBases[componentOf[i]] + offsets[i]));
  let maxLevel = 0;
  for (let i = 0; i < forwardRules.length; i++) {
    // Snapshot-dependent rules belong to one exact stratum: re-running a
    // negation or aggregate against a later snapshot can change its answer.
    // Ordinary monotone rules delayed by those dependencies instead have a
    // minimum stratum. Keeping them eligible at later levels ensures every new
    // scoped derivation receives its full monotone closure, even when a
    // conservative wildcard dependency orders a producer after its consumer.
    __setForwardRuleScopedStratumInfo(forwardRules[i], levels[i], metas[i].needsSnap);
    if (levels[i] > maxLevel) maxLevel = levels[i];
  }

  return maxLevel;
}

function __computeForwardRuleScopedSkipInfo(rule) {
  let needsSnap = false;
  let requiredLevel = 0;

  function addScopedUse(scopeTerm, idx, field) {
    if (scopeTerm instanceof GraphTerm) return true; // explicit scope

    // If scope term is a Var that appears elsewhere, it might be bound to a GraphTerm.
    // Be conservative and do not skip in that case.
    if (scopeTerm instanceof Var) {
      if (__varOccursElsewhereInPremise(rule.premise, scopeTerm.name, idx, field)) return false;
      needsSnap = true;
      requiredLevel = Math.max(requiredLevel, 1);
      return true;
    }

    needsSnap = true;
    const p0 = __logNaturalPriorityFromTerm(scopeTerm);
    requiredLevel = Math.max(requiredLevel, p0 !== null ? p0 : 1);
    return true;
  }

  for (let i = 0; i < rule.premise.length; i++) {
    const tr = rule.premise[i];
    if (!(tr && tr.p instanceof Iri)) continue;
    const pv = tr.p.value;

    if (pv === LOG_COLLECT_ALL_IN_IRI || pv === LOG_FOR_ALL_IN_IRI) {
      if (!addScopedUse(tr.o, i, 'o')) return null;
    } else if (pv === LOG_INCLUDES_IRI || pv === LOG_NOT_INCLUDES_IRI) {
      if (!addScopedUse(tr.s, i, 's')) return null;
    }
  }

  if (!needsSnap) return { needsSnap: false, requiredLevel: 0 };
  return { needsSnap: true, requiredLevel };
}

// -----------------------------------------------------------------------------
// log:conclusion cache
// -----------------------------------------------------------------------------
// Cache deductive closure for log:conclusion
const __logConclusionCache = new WeakMap(); // GraphTerm -> GraphTerm (deductive closure)

function __makeRuleFromTerms(left, right, isForward) {
  // Mirror Parser.makeRule, but usable at runtime (e.g., log:conclusion).
  let premiseTerm, conclTerm;

  if (isForward) {
    premiseTerm = left;
    conclTerm = right;
  } else {
    premiseTerm = right;
    conclTerm = left;
  }

  let isFuse = false;
  if (isForward) {
    if (conclTerm instanceof Literal && conclTerm.value === 'false') {
      isFuse = true;
    }
  }

  // Premise/conclusion terms must be formulas ({ ... }) to contribute triples.
  // true/false in either position simply means “no triples”.
  const rawPremise = premiseTerm instanceof GraphTerm ? premiseTerm.triples : [];
  const rawConclusion = conclTerm instanceof GraphTerm ? conclTerm.triples : [];

  const headBlankLabels = collectBlankLabelsInTriples(rawConclusion);
  const [premise, conclusion] = liftBlankRuleVars(rawPremise, rawConclusion);
  return new Rule(premise, conclusion, isForward, isFuse, headBlankLabels);
}

function __computeConclusionFromFormula(formula) {
  if (!(formula instanceof GraphTerm)) return null;

  const cached = __logConclusionCache.get(formula);
  if (cached) return cached;

  // Facts start as *all* triples in the formula, including rule triples.
  const facts2 = formula.triples.slice();

  // Extract rules from rule-triples present inside the formula.
  const fw = [];
  const bw = [];

  for (const tr of formula.triples) {
    // Treat {A} => {B} as a forward rule.
    if (isLogImplies(tr.p)) {
      fw.push(__copyProofSource(tr, __makeRuleFromTerms(tr.s, tr.o, true)));
      continue;
    }

    // Treat {A} <= {B} as the same rule in the other direction, i.e., {B} => {A},
    // so it participates in deductive closure even if only <= is used.
    if (isLogImpliedBy(tr.p)) {
      fw.push(__copyProofSource(tr, __makeRuleFromTerms(tr.o, tr.s, true)));
      // Also index it as a backward rule for completeness (helps proveGoals in some cases).
      bw.push(__copyProofSource(tr, __makeRuleFromTerms(tr.s, tr.o, false)));
      continue;
    }
  }

  // Saturate within this local formula only.
  forwardChain(facts2, fw, bw);

  const out = new GraphTerm(facts2.slice());
  __logConclusionCache.set(formula, out);
  return out;
}

// Controls whether human-readable proof comments are printed.
let proofCommentsEnabled = false;
// Super restricted mode: disable *all* builtins except => / <= (log:implies / log:impliedBy)
let superRestrictedMode = false;
let maxSearchFrames = DEFAULT_MAX_SEARCH_FRAMES;

// Initialize builtin evaluation (implemented in lib/builtins.js).
const { evalBuiltin, isBuiltinPred } = makeBuiltins({
  applySubstTerm,
  applySubstTriple,
  unifyTerm,
  unifyTermListAppend,
  termsEqual,
  proveGoals,
  isGroundTerm,
  iriValue,
  skolemIriFromGroundTerm,
  computeConclusionFromFormula: __computeConclusionFromFormula,
  getSuperRestrictedMode: () => superRestrictedMode,
  termFastKey,
  ensureFactIndexes,
  termsEqualNoIntDecimal,
});

// Initialize proof/output helpers (implemented in lib/explain.js).
const { printExplanation, renderProofDocument, collectOutputStringsFromFacts } = makeExplain({
  applySubstTerm,
  skolemKeyFromTerm,
  isBuiltinPred,
  findBackwardProofForGoal,
});

function skolemizeTermForHeadBlanks(t, headBlankLabels, mapping, skCounter, firingKey, globalMap) {
  if (t instanceof Blank) {
    const label = t.label;
    // Only skolemize blanks that occur explicitly in the rule head
    if (!headBlankLabels || !headBlankLabels.has(label)) {
      return t; // this is a data blank (e.g. bound via ?X), keep it
    }

    if (!Object.prototype.hasOwnProperty.call(mapping, label)) {
      // If we have a global cache keyed by firingKey, use it to ensure
      // deterministic blank IDs for the same rule+substitution instance.
      if (globalMap && firingKey) {
        const gk = `${firingKey}|${label}`;
        let sk = globalMap.get(gk);
        if (!sk) {
          const idx = skCounter[0];
          skCounter[0] += 1;
          sk = `_:sk_${idx}`;
          globalMap.set(gk, sk);
        }
        mapping[label] = sk;
      } else {
        const idx = skCounter[0];
        skCounter[0] += 1;
        mapping[label] = `_:sk_${idx}`;
      }
    }
    return new Blank(mapping[label], t.blankNodeKind);
  }

  if (t instanceof ListTerm) {
    return new ListTerm(
      t.elems.map((e) => skolemizeTermForHeadBlanks(e, headBlankLabels, mapping, skCounter, firingKey, globalMap)),
    );
  }

  if (t instanceof OpenListTerm) {
    return new OpenListTerm(
      t.prefix.map((e) => skolemizeTermForHeadBlanks(e, headBlankLabels, mapping, skCounter, firingKey, globalMap)),
      t.tailVar,
    );
  }

  if (t instanceof GraphTerm) {
    return new GraphTerm(
      t.triples.map((tr) =>
        skolemizeTripleForHeadBlanks(tr, headBlankLabels, mapping, skCounter, firingKey, globalMap),
      ),
    );
  }

  return t;
}

function skolemizeTripleForHeadBlanks(tr, headBlankLabels, mapping, skCounter, firingKey, globalMap) {
  // Fast path: the common case has no explicit head blanks.  Do not allocate a
  // replacement Triple or compute a firing key when skolemization cannot change
  // anything.  This matters for long single-premise chains such as
  // deep-taxonomy-100000, where every derived head triple is otherwise copied.
  if (!headBlankLabels || headBlankLabels.size === 0) return tr;
  return new Triple(
    skolemizeTermForHeadBlanks(tr.s, headBlankLabels, mapping, skCounter, firingKey, globalMap),
    skolemizeTermForHeadBlanks(tr.p, headBlankLabels, mapping, skCounter, firingKey, globalMap),
    skolemizeTermForHeadBlanks(tr.o, headBlankLabels, mapping, skCounter, firingKey, globalMap),
  );
}

// ===========================================================================
// Alpha equivalence helpers
// ===========================================================================

function __isRdfNilEmptyListPair(a, b) {
  return a instanceof Iri && a.value === RDF_NIL_IRI && b instanceof ListTerm && b.elems.length === 0;
}

function __numericInfosSameDatatypeEqual(ai, bi, exactDecimal) {
  if (!ai || !bi || ai.dt !== bi.dt) return false;
  if (ai.kind === 'bigint' && bi.kind === 'bigint') return ai.value === bi.value;

  if (exactDecimal && ai.dt === XSD_NS + 'decimal') {
    const da = parseXsdDecimalToBigIntScale(ai.lexStr);
    const db = parseXsdDecimalToBigIntScale(bi.lexStr);
    if (da && db) {
      const scale = Math.max(da.scale, db.scale);
      return da.num * pow10n(scale - da.scale) === db.num * pow10n(scale - db.scale);
    }
  }

  const an = ai.kind === 'bigint' ? Number(ai.value) : ai.value;
  const bn = bi.kind === 'bigint' ? Number(bi.value) : bi.value;
  return !Number.isNaN(an) && !Number.isNaN(bn) && an === bn;
}

function __literalsEqual(a, b, exactDecimal) {
  if (a.value === b.value) return true;
  if (literalsEquivalentAsXsdString(a.value, b.value)) return true;
  return __numericInfosSameDatatypeEqual(parseNumericLiteralInfo(a), parseNumericLiteralInfo(b), exactDecimal);
}

function __termArraysEqual(xs, ys, eq) {
  if (xs.length !== ys.length) return false;
  for (let i = 0; i < xs.length; i++) {
    if (!eq(xs[i], ys[i])) return false;
  }
  return true;
}

function __termsEqual(a, b, exactDecimal, lexical = false) {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.__tid && b.__tid && a.__tid === b.__tid) return true;

  // rdf:nil is equivalent to the empty list ()
  if (__isRdfNilEmptyListPair(a, b) || __isRdfNilEmptyListPair(b, a)) return true;
  if (a.constructor !== b.constructor) return false;

  if (a instanceof Iri) return a.value === b.value;
  if (a instanceof Literal) {
    return lexical ? literalLexicalKey(a) === literalLexicalKey(b) : __literalsEqual(a, b, exactDecimal);
  }
  if (a instanceof Var) return a.name === b.name;
  if (a instanceof Blank) return a.label === b.label;
  if (a instanceof ListTerm) {
    return __termArraysEqual(a.elems, b.elems, (x, y) => __termsEqual(x, y, exactDecimal, lexical));
  }
  if (a instanceof OpenListTerm) {
    return (
      a.tailVar === b.tailVar &&
      __termArraysEqual(a.prefix, b.prefix, (x, y) => __termsEqual(x, y, exactDecimal, lexical))
    );
  }
  if (a instanceof GraphTerm) return alphaEqGraphTriples(a.triples, b.triples);
  return false;
}

function termsEqual(a, b) {
  // Keep in sync with unifyTerm(): numeric-value equality, datatype-aware.
  return __termsEqual(a, b, false);
}

function termsEqualNoIntDecimal(a, b) {
  // Numeric equality ONLY when datatypes agree; decimals are compared exactly.
  return __termsEqual(a, b, true);
}

function triplesEqual(a, b) {
  return termsEqual(a.s, b.s) && termsEqual(a.p, b.p) && termsEqual(a.o, b.o);
}

// Statement-for-statement equality of quoted graphs, whose literals keep
// their lexical identity.
function triplesListEqual(xs, ys) {
  if (xs.length !== ys.length) return false;
  const eq = (a, b) => __termsEqual(a, b, false, true);
  for (let i = 0; i < xs.length; i++) {
    const x = xs[i];
    const y = ys[i];
    if (!(eq(x.s, y.s) && eq(x.p, y.p) && eq(x.o, y.o))) return false;
  }
  return true;
}

function collectProtectedNamesInTerm(t, protectedVars, protectedBlanks) {
  if (t instanceof Var) {
    protectedVars.add(t.name);
    return;
  }
  if (t instanceof Blank) {
    protectedBlanks.add(t.label);
    return;
  }
  if (t instanceof ListTerm) {
    for (const e of t.elems) collectProtectedNamesInTerm(e, protectedVars, protectedBlanks);
    return;
  }
  if (t instanceof OpenListTerm) {
    for (const e of t.prefix) collectProtectedNamesInTerm(e, protectedVars, protectedBlanks);
    protectedVars.add(t.tailVar);
    return;
  }
  if (t instanceof GraphTerm) {
    for (const tr of t.triples) {
      collectProtectedNamesInTerm(tr.s, protectedVars, protectedBlanks);
      collectProtectedNamesInTerm(tr.p, protectedVars, protectedBlanks);
      collectProtectedNamesInTerm(tr.o, protectedVars, protectedBlanks);
    }
  }
}

function collectProtectedNamesFromTermViaSubst(term, subst, protectedVars, protectedBlanks, seenVarNames) {
  if (term instanceof Var) {
    if (!subst || !Object.prototype.hasOwnProperty.call(subst, term.name)) return;
    if (seenVarNames.has(term.name)) return;
    seenVarNames.add(term.name);
    collectProtectedNamesInTerm(subst[term.name], protectedVars, protectedBlanks);
    return;
  }

  if (term instanceof ListTerm) {
    for (const e of term.elems)
      collectProtectedNamesFromTermViaSubst(e, subst, protectedVars, protectedBlanks, seenVarNames);
    return;
  }

  if (term instanceof OpenListTerm) {
    for (const e of term.prefix)
      collectProtectedNamesFromTermViaSubst(e, subst, protectedVars, protectedBlanks, seenVarNames);
    if (subst && Object.prototype.hasOwnProperty.call(subst, term.tailVar) && !seenVarNames.has(term.tailVar)) {
      seenVarNames.add(term.tailVar);
      collectProtectedNamesInTerm(subst[term.tailVar], protectedVars, protectedBlanks);
    }
    return;
  }

  if (term instanceof GraphTerm) {
    for (const tr of term.triples) {
      collectProtectedNamesFromTermViaSubst(tr.s, subst, protectedVars, protectedBlanks, seenVarNames);
      collectProtectedNamesFromTermViaSubst(tr.p, subst, protectedVars, protectedBlanks, seenVarNames);
      collectProtectedNamesFromTermViaSubst(tr.o, subst, protectedVars, protectedBlanks, seenVarNames);
    }
  }
}

function collectProtectedNamesForTerm(term, subst) {
  const protectedVars = new Set();
  const protectedBlanks = new Set();
  collectProtectedNamesFromTermViaSubst(term, subst, protectedVars, protectedBlanks, new Set());
  return { protectedVars, protectedBlanks };
}

// Alpha-equivalence for quoted formulas, up to *local* variable and blank-node renaming.
// Terms that originate from the surrounding substitution are treated as fixed and are
// therefore not alpha-renamable inside the quoted formula.
// Treats a formula as an unordered set of triples (order-insensitive match).
function alphaEqVarName(x, y, vmap, protectedVarsA, protectedVarsB) {
  const xProtected = protectedVarsA && protectedVarsA.has(x);
  const yProtected = protectedVarsB && protectedVarsB.has(y);
  if (xProtected || yProtected) return xProtected && yProtected && x === y;
  if (Object.prototype.hasOwnProperty.call(vmap, x)) return vmap[x] === y;
  vmap[x] = y;
  return true;
}

function alphaEqBlankLabel(x, y, bmap, protectedBlanksA, protectedBlanksB) {
  const xProtected = protectedBlanksA && protectedBlanksA.has(x);
  const yProtected = protectedBlanksB && protectedBlanksB.has(y);
  if (xProtected || yProtected) return xProtected && yProtected && x === y;
  if (Object.prototype.hasOwnProperty.call(bmap, x)) return bmap[x] === y;
  bmap[x] = y;
  return true;
}

function alphaEqTermInGraph(a, b, vmap, bmap, opts) {
  const protectedVarsA = opts && opts.protectedVarsA;
  const protectedVarsB = opts && opts.protectedVarsB;
  const protectedBlanksA = opts && opts.protectedBlanksA;
  const protectedBlanksB = opts && opts.protectedBlanksB;

  // Blank nodes: renamable only when they are local to the formula.
  if (a instanceof Blank && b instanceof Blank) {
    return alphaEqBlankLabel(a.label, b.label, bmap, protectedBlanksA, protectedBlanksB);
  }

  // Variables: renamable only when they are local to the formula.
  if (a instanceof Var && b instanceof Var) {
    return alphaEqVarName(a.name, b.name, vmap, protectedVarsA, protectedVarsB);
  }

  if (a instanceof Iri && b instanceof Iri) return a.value === b.value;
  if (a instanceof Literal && b instanceof Literal) return a.value === b.value;

  if (a instanceof ListTerm && b instanceof ListTerm) {
    if (a.elems.length !== b.elems.length) return false;
    for (let i = 0; i < a.elems.length; i++) {
      if (!alphaEqTermInGraph(a.elems[i], b.elems[i], vmap, bmap, opts)) return false;
    }
    return true;
  }

  if (a instanceof OpenListTerm && b instanceof OpenListTerm) {
    if (a.prefix.length !== b.prefix.length) return false;
    for (let i = 0; i < a.prefix.length; i++) {
      if (!alphaEqTermInGraph(a.prefix[i], b.prefix[i], vmap, bmap, opts)) return false;
    }
    // tailVar is a var-name string, so treat it as renamable too when local.
    return alphaEqVarName(a.tailVar, b.tailVar, vmap, protectedVarsA, protectedVarsB);
  }

  // Nested formulas: compare with fresh maps (separate scope), but keep the same
  // protected outer names so already-substituted terms stay fixed everywhere.
  if (a instanceof GraphTerm && b instanceof GraphTerm) {
    return alphaEqGraphTriples(a.triples, b.triples, opts);
  }

  return false;
}

function alphaEqTripleInGraph(a, b, vmap, bmap, opts) {
  return (
    alphaEqTermInGraph(a.s, b.s, vmap, bmap, opts) &&
    alphaEqTermInGraph(a.p, b.p, vmap, bmap, opts) &&
    alphaEqTermInGraph(a.o, b.o, vmap, bmap, opts)
  );
}

function alphaEqGraphTriples(xs, ys, opts) {
  if (xs.length !== ys.length) return false;
  // Fast path: exact same sequence.
  if (triplesListEqual(xs, ys)) return true;

  // Order-insensitive backtracking match, threading var/blank mappings.
  const used = new Array(ys.length).fill(false);

  function step(i, vmap, bmap) {
    if (i >= xs.length) return true;
    const x = xs[i];
    for (let j = 0; j < ys.length; j++) {
      if (used[j]) continue;
      const y = ys[j];
      // Cheap pruning when both predicates are IRIs.
      if (x.p instanceof Iri && y.p instanceof Iri && x.p.value !== y.p.value) continue;

      const v2 = { ...vmap };
      const b2 = { ...bmap };
      if (!alphaEqTripleInGraph(x, y, v2, b2, opts)) continue;

      used[j] = true;
      if (step(i + 1, v2, b2)) return true;
      used[j] = false;
    }
    return false;
  }

  return step(0, {}, {});
}

// ===========================================================================
// Indexes (facts + backward rules)
// ===========================================================================
//
// Facts:
//   - __byPred: Map<predicateId, number[]>   (indices into facts array)
//   - __byPS:   Map<predicateId, Map<subjectId, number[]>>
//   - __byPO:   Map<predicateId, Map<objectId, number[]>>
//   - __byPNonFastS / __byPNonFastO: Map<predicateId, number[]>
//       IRI-predicate facts whose subject/object cannot be indexed by fast key.
//       These are the fallback clauses for a constrained subject/object, just
//       like a Prolog clause index keeps variable-headed clauses as fallback.
//   - __varPred* indexes: facts whose predicate is a Var.  Only these non-IRI
//       predicate facts can unify with a ground IRI predicate goal.
//   - __byPSO:  Map<predicateId, Map<subjectKey, Map<objectKey, number|number[]>>>
//       Exact position bucket. Lookup keys are complete for the equality
//       triplesEqual accepts, so a miss is conclusive: no scan is needed.
//
// Backward rules:
//   - __byHeadPred:   Map<headPredicateId, Rule[]>
//   - __wildHeadPred: Rule[] (non-IRI head predicate)

// Compound-term fast-key interning.
// Used to index strict-ground list literals without relying on object identity.
//
// This is a major performance win for N3 programs that use compound terms
// (especially lists) as subjects/objects, e.g. tabling-style encodings.
const __compoundKeyToTid = new Map();
// Use a negative id space so we never collide with __tid (which is positive).
let __nextCompoundTid = -1;

const EMPTY_FACT_INDEX_BUCKET = Object.freeze([]);

function __internCompoundTid(key) {
  const hit = __compoundKeyToTid.get(key);
  if (hit !== undefined) return hit;
  const id = __nextCompoundTid--;
  __compoundKeyToTid.set(key, id);
  return id;
}

function termFastKey(t) {
  // Atomic terms that already have a stable id.
  if (t instanceof Iri || t instanceof Blank) return t.__tid;

  if (t instanceof Literal) {
    // Literal construction already computed a value-stable __tid for ordinary
    // short literals.  Avoid re-running literalParts()/datatype normalization
    // while building fact indexes; on data-heavy inputs this is a hot path.
    // Only the rare over-sized literal needs the value-based fallback because
    // prelude intentionally gives such literals per-object ids to avoid
    // retaining huge strings in the global interner.
    if (typeof t.value !== 'string' || t.value.length + 64 <= MAX_LITERAL_TID_LEN) return t.__tid;
    const norm = normalizeLiteralForTid(t.value);
    if (typeof norm === 'string' && norm.length > MAX_LITERAL_TID_LEN) return 'L:' + norm;
    return t.__tid;
  }

  // Structural fast key for strict-ground list terms.
  // We only index when every element has a fast key; otherwise return null.
  if (t instanceof ListTerm) {
    const cached = t.__ftid;
    if (cached !== undefined) return cached;

    const xs = t.elems;
    const parts = new Array(xs.length);
    for (let i = 0; i < xs.length; i++) {
      const k = termFastKey(xs[i]);
      if (k === null) return null;
      parts[i] = k;
    }

    // Use a compact separator; include length to avoid edge-case collisions.
    const key = 'L' + xs.length + '\u0001' + parts.join('\u0001');
    const id = __internCompoundTid(key);

    // Cache on the list object itself (lists are immutable in Eyeling).
    Object.defineProperty(t, '__ftid', { value: id, enumerable: false });
    return id;
  }

  return null;
}

function encodeLookupKeyPart(k) {
  if (typeof k === 'number') return 'T' + k;
  const s = String(k);
  return 'K' + s.length + ':' + s;
}

function literalLookupKey(t) {
  const boolInfo = parseBooleanLiteralInfo(t);
  if (boolInfo) return '\u0000B' + (boolInfo.value ? '1' : '0');

  const numInfo = parseNumericLiteralInfo(t);
  if (numInfo) {
    if (numInfo.kind === 'bigint') return '\u0000N' + numInfo.dt + '\u0000' + numInfo.value.toString();

    const n = numInfo.value;
    // Normal unification intentionally does not make NaN value-equal to NaN;
    // only identical lexical literals match through the ordinary __tid path.
    if (!Number.isNaN(n)) return '\u0000N' + numInfo.dt + '\u0000' + String(n);
  }

  // Covers exact literals plus plain string / xsd:string canonicalization, which
  // Literal construction already normalizes into a shared __tid.
  return termFastKey(t);
}

function termLookupKey(t) {
  // Lookup keys summarize the equality accepted by ordinary unifyTerm(), not
  // merely object identity.  This keeps literal-index pruning complete for
  // value-equivalent booleans/numerics such as true/"1"^^xsd:boolean and
  // 1.0/1.00, while preserving exact fast ids for IRIs, blanks, and strings.
  if (t instanceof Iri) {
    if (t.value === RDF_NIL_IRI) return '\u0000L0';
    return t.__tid;
  }
  if (t instanceof Blank) return t.__tid;
  if (t instanceof Literal) {
    const cached = t.__lookupKey;
    if (cached !== undefined) return cached;
    const key = literalLookupKey(t);
    Object.defineProperty(t, '__lookupKey', { value: key, enumerable: false });
    return key;
  }

  if (t instanceof ListTerm) {
    const cached = t.__lookupKey;
    if (cached !== undefined) return cached === false ? null : cached;

    const xs = t.elems;
    if (xs.length === 0) {
      Object.defineProperty(t, '__lookupKey', { value: '\u0000L0', enumerable: false });
      return '\u0000L0';
    }

    const parts = new Array(xs.length);
    for (let i = 0; i < xs.length; i++) {
      const k = termLookupKey(xs[i]);
      if (k === null) {
        Object.defineProperty(t, '__lookupKey', { value: false, enumerable: false });
        return null;
      }
      parts[i] = encodeLookupKeyPart(k);
    }

    const key = '\u0000L' + xs.length + '\u0001' + parts.join('\u0001');
    Object.defineProperty(t, '__lookupKey', { value: key, enumerable: false });
    return key;
  }

  return null;
}

function resetFactIndexes(facts) {
  if (!facts) return;
  for (const name of FACT_INDEX_ALL_FIELDS) {
    try { delete facts[name]; } catch {}
  }
}

function ensureFactIndexes(facts) {
  // Called on every candidateFacts / hasFactIndexed / pushFactIndexed. The
  // fields are only ever created together, so one of them answers for all ten
  // and there is no closure to allocate.
  if (facts.__byPred !== undefined) return;

  for (const name of FACT_INDEX_MAP_FIELDS) __defineHiddenWritable(facts, name, new Map());
  for (const name of FACT_INDEX_ARRAY_FIELDS) __defineHiddenWritable(facts, name, []);
  __defineHiddenWritable(facts, '__deepListS', new Map());

  for (let i = 0; i < facts.length; i++) indexFact(facts, facts[i], i);
}

function cloneFactIndexesForSnapshot(src, dest) {
  ensureFactIndexes(src);

  function cloneArrayMap(map) {
    const out = new Map();
    for (const [k, arr] of map) out.set(k, arr.slice());
    return out;
  }

  function clonePsoMap(map) {
    const out = new Map();
    for (const [pk, byS] of map) {
      const outS = new Map();
      for (const [sk, byO] of byS) {
        const outO = new Map();
        for (const [ok, v] of byO) outO.set(ok, typeof v === 'number' ? v : v.slice());
        outS.set(sk, outO);
      }
      out.set(pk, outS);
    }
    return out;
  }

  function cloneNestedArrayMap(map) {
    const out = new Map();
    for (const [k, inner] of map) {
      const innerOut = new Map();
      for (const [k2, arr] of inner) innerOut.set(k2, arr.slice());
      out.set(k, innerOut);
    }
    return out;
  }

  for (const name of FACT_INDEX_ARRAY_MAP_FIELDS) __defineHiddenWritable(dest, name, cloneArrayMap(src[name]));
  for (const name of FACT_INDEX_NESTED_ARRAY_MAP_FIELDS) __defineHiddenWritable(dest, name, cloneNestedArrayMap(src[name]));
  for (const name of FACT_INDEX_PSO_FIELDS) __defineHiddenWritable(dest, name, clonePsoMap(src[name]));
  for (const name of FACT_INDEX_ARRAY_FIELDS) __defineHiddenWritable(dest, name, src[name].slice());
  __defineHiddenWritable(dest, '__deepListS', new Map());
}

function pushMapArray(map, key, value) {
  let bucket = map.get(key);
  if (!bucket) {
    bucket = [];
    map.set(key, bucket);
  }
  bucket.push(value);
}

function getOrCreateMap(map, key) {
  let inner = map.get(key);
  if (!inner) {
    inner = new Map();
    map.set(key, inner);
  }
  return inner;
}

function indexFact(facts, tr, idx) {
  if (facts.__deepListS.size) facts.__deepListS.clear();
  const sk = termLookupKey(tr.s);
  const ok = termLookupKey(tr.o);

  if (tr.p instanceof Iri) {
    // Use predicate term id as the primary key to avoid hashing long IRI strings.
    const pk = tr.p.__tid;

    pushMapArray(facts.__byPred, pk, idx);

    if (sk !== null) {
      pushMapArray(getOrCreateMap(facts.__byPS, pk), sk, idx);
    } else {
      pushMapArray(facts.__byPNonFastS, pk, idx);
    }

    if (ok !== null) {
      pushMapArray(getOrCreateMap(facts.__byPO, pk), ok, idx);
    } else {
      pushMapArray(facts.__byPNonFastO, pk, idx);
    }

    if (sk !== null && ok !== null) {
      const byO = getOrCreateMap(getOrCreateMap(facts.__byPSO, pk), sk);
      const prev = byO.get(ok);
      if (prev === undefined) byO.set(ok, idx);
      else if (typeof prev === 'number') byO.set(ok, [prev, idx]);
      else prev.push(idx);
    }
  } else if (tr.p instanceof Var) {
    facts.__varPred.push(idx);

    if (sk !== null) {
      pushMapArray(facts.__varPredPS, sk, idx);
    } else {
      facts.__varPredNonFastS.push(idx);
    }

    if (ok !== null) {
      pushMapArray(facts.__varPredPO, ok, idx);
    } else {
      facts.__varPredNonFastO.push(idx);
    }
  }

}

function mergeIndexBuckets(primary, fallback) {
  const a = primary && primary.length ? primary : null;
  const b = fallback && fallback.length ? fallback : null;
  if (!a && !b) return EMPTY_FACT_INDEX_BUCKET;
  if (!a) return b;
  if (!b) return a;
  const out = new Array(a.length + b.length);
  for (let i = 0; i < a.length; i++) out[i] = a[i];
  for (let i = 0; i < b.length; i++) out[a.length + i] = b[i];
  // Every other bucket is appended in increasing fact position; this one is two
  // such runs back to back, so it cannot be binary-searched.
  out.__mixedOrder = true;
  return out;
}

function selectPositionIndexedCandidates(all, exactByS, fallbackS, sk, exactByO, fallbackO, ok) {
  if (sk === null && ok === null) return all && all.length ? all : EMPTY_FACT_INDEX_BUCKET;

  let sBucket = null;
  if (sk !== null) sBucket = mergeIndexBuckets(exactByS || null, fallbackS || null);

  let oBucket = null;
  if (ok !== null) oBucket = mergeIndexBuckets(exactByO || null, fallbackO || null);

  if (sk !== null && ok !== null) return sBucket.length <= oBucket.length ? sBucket : oBucket;
  return sk !== null ? sBucket : oBucket;
}

function listLookupSpec(term) {
  if (!(term instanceof ListTerm) || term.elems.length === 0) return null;
  const positions = [];
  const keys = [];
  for (let i = 0; i < term.elems.length; i++) {
    const key = termLookupKey(term.elems[i]);
    if (key === null) continue;
    positions.push(i);
    keys.push(encodeLookupKeyPart(key));
  }
  if (positions.length === 0) return null;
  return {
    length: term.elems.length,
    positions,
    shape: term.elems.length + ':' + positions.join(','),
    key: keys.join('\u0001'),
  };
}

function demandListSubjectCandidates(facts, predicateKey, subject) {
  const spec = listLookupSpec(subject);
  if (!spec) return null;

  let byShape = facts.__deepListS.get(predicateKey);
  if (!byShape) {
    byShape = new Map();
    facts.__deepListS.set(predicateKey, byShape);
  }
  let index = byShape.get(spec.shape);
  if (!index) {
    index = new Map();
    const candidates = facts.__byPred.get(predicateKey) || EMPTY_FACT_INDEX_BUCKET;
    for (let i = 0; i < candidates.length; i++) {
      const factIndex = candidates[i];
      const factSubject = facts[factIndex].s;
      if (!(factSubject instanceof ListTerm) || factSubject.elems.length !== spec.length) continue;
      // Non-ground lists already live in __byPNonFastS and must remain in the
      // fallback bucket so that variables and protected terms stay complete.
      if (termLookupKey(factSubject) === null) continue;
      const parts = new Array(spec.positions.length);
      let usable = true;
      for (let j = 0; j < spec.positions.length; j++) {
        const key = termLookupKey(factSubject.elems[spec.positions[j]]);
        if (key === null) {
          usable = false;
          break;
        }
        parts[j] = encodeLookupKeyPart(key);
      }
      if (usable) pushMapArray(index, parts.join('\u0001'), factIndex);
    }
    byShape.set(spec.shape, index);
  }
  return index.get(spec.key) || EMPTY_FACT_INDEX_BUCKET;
}

function candidateFacts(facts, goal) {
  ensureFactIndexes(facts);

  if (goal.p instanceof Iri) {
    const pk = goal.p.__tid;

    const sk = termLookupKey(goal.s);
    const ok = termLookupKey(goal.o);

    let byPS = null;
    if (sk !== null) {
      const ps = facts.__byPS.get(pk);
      if (ps) byPS = ps.get(sk) || null;
    }
    const byPNonFastS = sk !== null ? facts.__byPNonFastS.get(pk) || null : null;

    let byPO = null;
    if (ok !== null) {
      const po = facts.__byPO.get(pk);
      if (po) byPO = po.get(ok) || null;
    }
    const byPNonFastO = ok !== null ? facts.__byPNonFastO.get(pk) || null : null;

    const deepListS = sk === null ? demandListSubjectCandidates(facts, pk, goal.s) : null;
    let exact;
    if (deepListS) {
      const sBucket = mergeIndexBuckets(deepListS, byPNonFastS);
      if (ok !== null) {
        const oBucket = mergeIndexBuckets(byPO, byPNonFastO);
        exact = sBucket.length <= oBucket.length ? sBucket : oBucket;
      } else {
        exact = sBucket;
      }
    } else {
      exact = selectPositionIndexedCandidates(
        facts.__byPred.get(pk) || null,
        byPS,
        byPNonFastS,
        sk,
        byPO,
        byPNonFastO,
        ok,
      );
    }

    let varPredPS = null;
    if (sk !== null) varPredPS = facts.__varPredPS.get(sk) || null;

    let varPredPO = null;
    if (ok !== null) varPredPO = facts.__varPredPO.get(ok) || null;

    const wild = selectPositionIndexedCandidates(
      facts.__varPred,
      varPredPS,
      sk !== null ? facts.__varPredNonFastS : null,
      sk,
      varPredPO,
      ok !== null ? facts.__varPredNonFastO : null,
      ok,
    );

    return {
      exact,
      wild,
      exactLen: exact.length,
      wildLen: wild.length,
      totalLen: exact.length + wild.length,
    };
  }

  return null;
}

function hasFactIndexed(facts, tr) {
  ensureFactIndexes(facts);


  if (tr.p instanceof Iri) {
    const pk = tr.p.__tid;
    const sk = termLookupKey(tr.s);

    // A fact equal to `tr` has equal lookup keys, so when both keys exist the
    // exact bucket decides membership outright: absent means absent.
    if (sk !== null) {
      const okExact = termLookupKey(tr.o);
      if (okExact !== null) {
        const byS = facts.__byPSO.get(pk);
        const byO = byS === undefined ? undefined : byS.get(sk);
        const hit = byO === undefined ? undefined : byO.get(okExact);
        if (hit === undefined) return false;
        if (typeof hit === 'number') return triplesEqual(facts[hit], tr);
        return hit.some((i) => triplesEqual(facts[i], tr));
      }
    }

    let best = null;

    if (sk !== null) {
      const ps = facts.__byPS.get(pk);
      if (!ps) return false;
      const psb = ps.get(sk);
      if (!psb || psb.length === 0) return false;
      best = psb;
    }

    const ok = termLookupKey(tr.o);
    if (ok !== null) {
      const po = facts.__byPO.get(pk);
      if (!po) return false;
      const pob = po.get(ok);
      if (!pob || pob.length === 0) return false;
      if (!best || pob.length < best.length) best = pob;
    }

    if (best) return best.some((i) => triplesEqual(facts[i], tr));

    const pb = facts.__byPred.get(pk) || [];
    return pb.some((i) => triplesEqual(facts[i], tr));
  }

  // Non-IRI predicate: fall back to strict triple equality.
  return facts.some((t) => triplesEqual(t, tr));
}

function pushFactIndexed(facts, tr) {
  ensureFactIndexes(facts);
  const idx = facts.length;
  facts.push(tr);
  indexFact(facts, tr, idx);
}

// premises is a thunk: arguments evaluate eagerly, and instantiating a rule's
// body per derived fact is pure waste on the default path, which captures no
// explanations.
function makeDerivedRecord(fact, rule, premises, subst, captureExplanations) {
  if (captureExplanations === false) return { fact };
  const list = typeof premises === 'function' ? premises() : premises;
  return new DerivedFact(fact, rule, list.slice(), __cloneSubst(subst));
}

function ensureBackRuleIndexes(backRules) {
  if (backRules.__byHeadPred && backRules.__wildHeadPred) return;

  __defineHiddenWritable(backRules, '__byHeadPred', new Map());
  __defineHiddenWritable(backRules, '__wildHeadPred', []);

  for (const r of backRules) indexBackRule(backRules, r);
}

function indexBackRule(backRules, r) {
  if (!r || !r.conclusion || r.conclusion.length !== 1) return;
  const head = r.conclusion[0];
  if (head && head.p instanceof Iri) {
    pushMapArray(backRules.__byHeadPred, head.p.__tid, r);
  } else {
    backRules.__wildHeadPred.push(r);
  }
}

function isSinglePremiseAgendaRuleSafe(r, backRules) {
  if (!r || r.isFuse || !Array.isArray(r.premise) || r.premise.length !== 1) return false;

  // Keep agenda firing restricted to rules whose observable output order is
  // already stable in the legacy engine. Dynamic heads and head-blank
  // skolemization are deliberately left on the old path so example outputs keep
  // the same derived blank labels and rule-promotion behavior.
  if (r.__dynamicConclusionTerm) return false;
  if (r.__fromRulePromotion) return false;
  if (r.headBlankLabels && r.headBlankLabels.size) return false;

  const goal = r.premise[0];

  // Builtin-only bodies need the normal proveGoals path because they can
  // succeed without matching an extensional fact and may depend on scoped state.
  if (isBuiltinPred(goal.p)) return false;

  // Safe only when the sole premise cannot be satisfied via backward rules.
  // Otherwise matching just against newly-seen facts would be incomplete.
  ensureBackRuleIndexes(backRules);
  if (goal.p instanceof Iri) {
    if ((backRules.__byHeadPred.get(goal.p.__tid) || []).length) return false;
    if (backRules.__wildHeadPred.length) return false;
    return true;
  }

  return backRules.__wildHeadPred.length === 0;
}

function mergeSinglePremiseAgendaBuckets(...buckets) {
  let out = null;
  let seen = null;

  for (const bucket of buckets) {
    if (!bucket || bucket.length === 0) continue;

    if (out === null) {
      out = bucket.length === 1 ? [bucket[0]] : bucket.slice();
      if (bucket.length > 1) seen = new Set(out);
      continue;
    }

    if (!seen) seen = new Set(out);
    for (const entry of bucket) {
      if (seen.has(entry)) continue;
      seen.add(entry);
      out.push(entry);
    }
  }

  return out;
}

function makeSinglePremiseAgendaIndex(forwardRules, backRules) {
  const index = {
    byPred: new Map(),
    byPredAll: new Map(),
    byPS: new Map(),
    byPO: new Map(),
    allIriPred: [],
    wildPred: [],
    wildPS: new Map(),
    wildPO: new Map(),
    indexed: new Set(),
    size: 0,
  };

  for (let i = 0; i < forwardRules.length; i++) {
    const r = forwardRules[i];
    if (!isSinglePremiseAgendaRuleSafe(r, backRules)) continue;

    const goal = r.premise[0];
    const goalSKey = termLookupKey(goal.s);
    const goalOKey = termLookupKey(goal.o);
    const fastSubjectVar = goal.p instanceof Iri && goal.s instanceof Var && goalOKey !== null ? goal.s.name : null;
    const fastObjectVar = goal.p instanceof Iri && goal.o instanceof Var && goalSKey !== null ? goal.o.name : null;
    const entry = {
      rule: r,
      ruleIndex: i,
      goal,
      goalPredTid: goal.p instanceof Iri ? goal.p.__tid : null,
      goalSKey,
      goalOKey,
      needsSkipCheck: !!(r.__needsForwardSkipCheck || (r.__scopedStratumInfo && r.__scopedStratumInfo.needsSnap)),
      fastSubjectVar,
      fastObjectVar,
    };

    index.indexed.add(r);
    index.size += 1;

    if (entry.goalPredTid !== null) {
      pushMapArray(index.byPredAll, entry.goalPredTid, entry);
      index.allIriPred.push(entry);
      if (entry.goalSKey === null && entry.goalOKey === null) pushMapArray(index.byPred, entry.goalPredTid, entry);
      if (entry.goalSKey !== null) pushMapArray(getOrCreateMap(index.byPS, entry.goalPredTid), entry.goalSKey, entry);
      if (entry.goalOKey !== null) pushMapArray(getOrCreateMap(index.byPO, entry.goalPredTid), entry.goalOKey, entry);
    } else {
      if (entry.goalSKey === null && entry.goalOKey === null) index.wildPred.push(entry);
      if (entry.goalSKey !== null) pushMapArray(index.wildPS, entry.goalSKey, entry);
      if (entry.goalOKey !== null) pushMapArray(index.wildPO, entry.goalOKey, entry);
    }
  }

  return index;
}

function getSinglePremiseAgendaCandidates(index, fact) {
  if (!index || index.size === 0) return null;

  const sk = termLookupKey(fact.s);
  const ok = termLookupKey(fact.o);

  let exact = null;
  if (fact.p instanceof Iri) {
    const pk = fact.p.__tid;
    if ((sk === null && containsVarTerm(fact.s)) || (ok === null && containsVarTerm(fact.o))) {
      // A fact with a variable-bearing subject/object (most importantly a
      // top-level variable fact such as `?S :p ?O.`) can match rules whose
      // premise is fixed in that position. The ordinary `(p,s)` / `(p,o)` lookup
      // would miss those rules, so fall back to all agenda-indexed rules for
      // this predicate. Do not do this merely for non-fast quoted formulas:
      // they are not wildcards, and broad fallback would over-fire rules that
      // rely on protected blank-node/formula unification semantics.
      exact = index.byPredAll.get(pk) || null;
    } else {
      const byPred = index.byPred.get(pk) || null;
      let byPS = null;
      const ps = index.byPS.get(pk);
      if (ps) byPS = ps.get(sk) || null;
      let byPO = null;
      const po = index.byPO.get(pk);
      if (po) byPO = po.get(ok) || null;

      exact = mergeSinglePremiseAgendaBuckets(byPred, byPS, byPO);
    }
  } else if (fact.p instanceof Var) {
    // A variable-predicate fact can match any IRI-predicate agenda rule.
    // This is deliberately broad and relies on final unification below; such
    // facts are uncommon and correctness matters more than over-indexing them.
    exact = index.allIriPred.length ? index.allIriPred : null;
  }

  const wildPred = index.wildPred.length ? index.wildPred : null;
  let wildPS = null;
  if (sk !== null) wildPS = index.wildPS.get(sk) || null;

  let wildPO = null;
  if (ok !== null) wildPO = index.wildPO.get(ok) || null;

  const wild = mergeSinglePremiseAgendaBuckets(wildPred, wildPS, wildPO);

  if (!exact && !wild) return null;
  return { exact, wild, exactLen: exact ? exact.length : 0, wildLen: wild ? wild.length : 0 };
}

// ===========================================================================
// Special predicate helpers
// ===========================================================================

function isLogImplies(p) {
  return p instanceof Iri && p.value === LOG_IMPLIES_IRI;
}

function isLogImpliedBy(p) {
  return p instanceof Iri && p.value === LOG_IMPLIED_BY_IRI;
}

function isLogMemoize(p) {
  return p instanceof Iri && p.value === LOG_MEMOIZE_IRI;
}

function isTruthyMemoizeObject(o) {
  if (!(o instanceof Literal)) return false;
  if (o.value === 'true') return true;
  const info = parseBooleanLiteralInfo(o);
  return !!(info && info.value === true);
}

// ===========================================================================
// Predicate memoization declarations
// ===========================================================================
//
// Eyeling accepts top-level declarations of the form:
//   :predicate log:memoize true.
// They are engine directives, not data facts.  Each declaration asks the
// backward prover to table completed answers for that predicate during the
// current reasoning scope.  The hint is deliberately predicate-local and
// conservative: unbound calls and finite-result probes still use the normal
// path, and cached answers are invalidated when the fact/rule scope changes.

function __extractLogMemoizeDeclarations(facts) {
  const memoized = new Set();
  if (!Array.isArray(facts) || facts.length === 0) return memoized;

  let write = 0;
  let removed = false;
  for (let read = 0; read < facts.length; read++) {
    const tr = facts[read];
    if (tr && isLogMemoize(tr.p) && tr.s instanceof Iri && isTruthyMemoizeObject(tr.o)) {
      memoized.add(tr.s.__tid);
      removed = true;
      continue;
    }
    if (write !== read) facts[write] = tr;
    write++;
  }

  if (removed) {
    facts.length = write;
    resetFactIndexes(facts);
  }
  return memoized;
}

function __attachMemoizedPredicates(scopeCarrier, memoized) {
  if (!scopeCarrier || !memoized || memoized.size === 0) return;
  __setHiddenWritable(scopeCarrier, 'memoizedPredicates', memoized);
}

function __memoizedPredicateSet(facts, backRules) {
  return (facts && facts.memoizedPredicates) || (backRules && backRules.memoizedPredicates) || null;
}

function __predicateIsMemoized(facts, backRules, p) {
  if (!(p instanceof Iri)) return false;
  const memoized = __memoizedPredicateSet(facts, backRules);
  return !!(memoized && memoized.has(p.__tid));
}

function __makePredicateMemoTable() {
  return {
    scopeVersion: null,
    entries: new Map(),
  };
}

function __ensurePredicateMemoTable(facts, backRules) {
  let table = (facts && facts.predicateMemoTable) || (backRules && backRules.predicateMemoTable) || null;
  if (!table) table = __makePredicateMemoTable();
  __setHiddenWritable(facts, 'predicateMemoTable', table);
  __setHiddenWritable(backRules, 'predicateMemoTable', table);

  const version = goalTableScopeVersion(facts, backRules);
  if (table.scopeVersion !== version) {
    table.scopeVersion = version;
    table.entries.clear();
  }
  return table;
}

function __memoKeyPart(t) {
  if (__termHasVarOrBlank(t)) return { bound: false, text: '_' };
  const fast = termLookupKey(t);
  if (fast !== null) return { bound: true, text: encodeLookupKeyPart(fast) };
  return { bound: true, text: skolemKeyFromTerm(t) };
}

function __predicateMemoKey(goal) {
  if (!(goal && goal.p instanceof Iri)) return null;
  const sPart = __memoKeyPart(goal.s);
  const oPart = __memoKeyPart(goal.o);
  if (!sPart.bound && !oPart.bound) return null;
  return `${goal.p.__tid}|${sPart.text}|${oPart.text}`;
}

function __makePredicateMemoEntry() {
  return {
    computing: false,
    complete: false,
    unsafe: false,
    answers: [],
    answerKeys: new Set(),
  };
}

function __getPredicateMemoEntry(facts, backRules, key) {
  const table = __ensurePredicateMemoTable(facts, backRules);
  let entry = table.entries.get(key);
  if (!entry) {
    entry = __makePredicateMemoEntry();
    table.entries.set(key, entry);
  }
  return entry;
}

function __canStorePredicateMemo(maxResults) {
  return !(typeof maxResults === 'number' && maxResults > 0);
}

function __canMemoizeAnswerTerm(t) {
  if (t instanceof Var || t instanceof OpenListTerm) return false;
  if (t instanceof ListTerm) return t.elems.every(__canMemoizeAnswerTerm);
  if (t instanceof GraphTerm) return t.triples.every((tr) => __canMemoizeAnswerTerm(tr.s) && __canMemoizeAnswerTerm(tr.p) && __canMemoizeAnswerTerm(tr.o));
  return true;
}

function __memoAnswerKeyPart(t) {
  const fast = termLookupKey(t);
  if (fast !== null) return encodeLookupKeyPart(fast);
  return skolemKeyFromTerm(t);
}

function __memoAnswerKey(tr) {
  return __memoAnswerKeyPart(tr.s) + '\t' + __memoAnswerKeyPart(tr.p) + '\t' + __memoAnswerKeyPart(tr.o);
}

function __storePredicateMemoAnswer(entry, rawGoal, subst) {
  const answer = applySubstTriple(rawGoal, subst || {});
  if (!__canMemoizeAnswerTerm(answer.s) || !__canMemoizeAnswerTerm(answer.p) || !__canMemoizeAnswerTerm(answer.o)) {
    entry.unsafe = true;
    return;
  }
  const key = __memoAnswerKey(answer);
  if (entry.answerKeys.has(key)) return;
  entry.answerKeys.add(key);
  entry.answers.push(answer);
}

// ===========================================================================
// Completed-goal answer tables (minimal tabling)
// ===========================================================================
//
// This is intentionally conservative:
//   - only *completed* answer sets are cached
//   - pending goals are never exposed
//   - cache entries are invalidated whenever facts, backward rules, or the
//     scoped-snapshot context change
//
// So this improves reuse across repeated backward proofs without changing the
// semantics of recursive goals.

// While a forward rule streams its body, the store is pinned: the body sees the
// facts that existed when the rule started, so a rule cannot consume its own
// conclusions mid-enumeration and its own conclusions do not invalidate the memo.
function __factsLimitOf(facts) {
  return facts && typeof facts.__factsLimit === 'number' ? facts.__factsLimit : Infinity;
}

function __pinFacts(facts, limit) {
  if (Array.isArray(facts)) __setHiddenWritable(facts, '__factsLimit', limit);
}

function __unpinFacts(facts) {
  if (Array.isArray(facts)) __setHiddenWritable(facts, '__factsLimit', undefined);
}

function goalTableScopeVersion(facts, backRules) {
  const factCount = Array.isArray(facts) ? Math.min(facts.length, __factsLimitOf(facts)) : 0;
  const backRuleCount = Array.isArray(backRules) ? backRules.length : 0;
  const scopedLevel = facts && typeof facts.__scopedClosureLevel === 'number' ? facts.__scopedClosureLevel : 0;
  const hasScopedSnapshot = facts && facts.__scopedSnapshot ? 1 : 0;
  return `${factCount}|${backRuleCount}|${scopedLevel}|${hasScopedSnapshot}`;
}

function __makeGoalTable() {
  return {
    scopeVersion: null,
    entries: new Map(),
  };
}

function __attachGoalTable(scopeCarrier, goalTable) {
  if (!scopeCarrier) return goalTable;
  __setHiddenWritable(scopeCarrier, 'goalTable', goalTable);
  return goalTable;
}

function __ensureGoalTable(facts, backRules) {
  let table = (facts && facts.goalTable) || (backRules && backRules.goalTable) || null;
  if (!table) table = __makeGoalTable();
  __attachGoalTable(facts, table);
  __attachGoalTable(backRules, table);

  const version = goalTableScopeVersion(facts, backRules);
  if (table.scopeVersion !== version) {
    table.scopeVersion = version;
    table.entries.clear();
  }
  return table;
}

function __goalMemoTripleKey(tr) {
  return skolemKeyFromTerm(tr.s) + '\t' + skolemKeyFromTerm(tr.p) + '\t' + skolemKeyFromTerm(tr.o);
}

function __goalMemoKey(goals, subst, facts, opts) {
  const parts = new Array(goals.length);
  for (let i = 0; i < goals.length; i++) parts[i] = __goalMemoTripleKey(applySubstTriple(goals[i], subst || {}));
  const mode = opts && opts.deferBuiltins ? 'D1' : 'D0';
  // A semi-naive sweep answers a narrower question than a full one, so its
  // solutions must not be handed to a caller that asked for the full set.
  const deltaTag = opts && opts.deltaStart ? `|d${opts.deltaStart}` : '';
  const scopedLevel = facts && typeof facts.__scopedClosureLevel === 'number' ? facts.__scopedClosureLevel : 0;
  const scopedTag = facts && facts.__scopedSnapshot ? 'S' : 'N';
  let keepVarsTag = '';
  if (opts && opts.keepVars) {
    const keepVars = Array.isArray(opts.keepVars) ? opts.keepVars.slice() : Array.from(opts.keepVars);
    keepVars.sort();
    keepVarsTag = `|K:${keepVars.join(',')}`;
  }
  return `${mode}${deltaTag}|${scopedTag}|${scopedLevel}${keepVarsTag}|${parts.join('\n')}`;
}

function __cloneGoalSolutions(solutions) {
  const out = new Array(solutions.length);
  for (let i = 0; i < solutions.length; i++) out[i] = { ...solutions[i] };
  return out;
}

function __canLookupGoalMemo(visited) {
  return !visited || visited.length === 0;
}

// __cloneGoalSolutions copies the whole array, so memoising a very large answer
// set doubles the peak for reuse no rule body realistically gets.
const GOAL_MEMO_MAX_ANSWERS = 100000;

function __canStoreGoalMemo(visited, maxResults, answerCount) {
  if (typeof answerCount === 'number' && answerCount > GOAL_MEMO_MAX_ANSWERS) return false;
  return (!visited || visited.length === 0) && !(typeof maxResults === 'number' && maxResults > 0);
}

// ===========================================================================
// Unification + substitution
// ===========================================================================

function containsVarTerm(t, v = null) {
  if (t instanceof Var) return v === null || t.name === v;
  if (t instanceof ListTerm) return t.elems.some((e) => containsVarTerm(e, v));
  if (t instanceof OpenListTerm) return t.prefix.some((e) => containsVarTerm(e, v)) || v === null || t.tailVar === v;
  if (t instanceof GraphTerm)
    return t.triples.some((tr) => containsVarTerm(tr.s, v) || containsVarTerm(tr.p, v) || containsVarTerm(tr.o, v));
  return false;
}

function isGroundTermInGraph(t) {
  // variables inside graph terms are treated as local placeholders,
  // so they don't make the *surrounding triple* non-ground.
  if (t instanceof OpenListTerm) return false;
  if (t instanceof ListTerm) return t.elems.every((e) => isGroundTermInGraph(e));
  if (t instanceof GraphTerm) return t.triples.every((tr) => isGroundTripleInGraph(tr));
  // Iri/Literal/Blank/Var are all OK inside formulas
  return true;
}

function isGroundTripleInGraph(tr) {
  return isGroundTermInGraph(tr.s) && isGroundTermInGraph(tr.p) && isGroundTermInGraph(tr.o);
}

function isGroundTerm(t) {
  if (t instanceof Iri || t instanceof Literal || t instanceof Blank) return true;
  if (t instanceof Var) return false;
  if (t instanceof ListTerm) return t.elems.every((e) => isGroundTerm(e));
  if (t instanceof OpenListTerm) return false;
  if (t instanceof GraphTerm) return t.triples.every((tr) => isGroundTripleInGraph(tr));
  return true;
}

function isGroundTriple(tr) {
  return isGroundTerm(tr.s) && isGroundTerm(tr.p) && isGroundTerm(tr.o);
}

// Canonical JSON-ish encoding for use as a Skolem cache key.
// We only *call* this on ground terms in log:skolem, but it is
// robust to seeing vars/open lists anyway.
function skolemKeyFromTerm(t) {
  function enc(u) {
    if (u instanceof Iri) return ['I', u.value];
    if (u instanceof Literal) return ['L', u.value];
    if (u instanceof Blank) return ['B', u.label];
    if (u instanceof Var) return ['V', u.name];
    if (u instanceof ListTerm) return ['List', u.elems.map(enc)];
    if (u instanceof OpenListTerm) return ['OpenList', u.prefix.map(enc), u.tailVar];
    if (u instanceof GraphTerm) return ['Graph', u.triples.map((tr) => [enc(tr.s), enc(tr.p), enc(tr.o)])];
    return ['Other', String(u)];
  }
  return JSON.stringify(enc(t));
}

function skolemIriFromGroundTerm(t) {
  // t must be ground (checked by caller).
  const key = skolemKeyFromTerm(t);
  let iri = skolemCache.get(key);
  if (!iri) {
    const id = skolemIdForKey(key);
    iri = internIri(SKOLEM_NS + id);
    skolemCache.set(key, iri);
  }
  return iri;
}

function applySubstTerm(t, s) {
  // Hot fast path: most terms are already-ground atomic terms.
  if (t instanceof Iri || t instanceof Literal || t instanceof Blank) return t;

  // Common case: variable
  if (t instanceof Var) {
    const first = s[t.name];
    if (first === undefined) return t;

    // Follow chains X -> Y -> ... until we hit a non-var or a cycle.
    // Avoid allocating a Set in the common case (short chains).
    let cur = first;
    const seen0 = t.name;
    let seen1 = null;
    let seen2 = null;
    let seenSet = null;
    let steps = 0;

    while (cur instanceof Var) {
      const name = cur.name;

      // Cycle check
      if (name === seen0 || name === seen1 || name === seen2 || (seenSet && seenSet.has(name))) {
        return cur;
      }

      if (steps == 0) {
        seen1 = name;
      } else if (steps == 1) {
        seen2 = name;
      } else if (steps == 2) {
        seenSet = new Set([seen0, seen1, seen2]);
        seenSet.add(name);
      } else if (seenSet) {
        seenSet.add(name);
      }

      const nxt = s[name];
      if (nxt === undefined) break;
      cur = nxt;

      steps += 1;
      // Safety guard against pathological substitutions
      if (steps > 1024) break;
    }

    if (cur instanceof Var) return cur;
    // Bound to a non-var term: apply substitution recursively in case it contains variables inside.
    return applySubstTerm(cur, s);
  }

  // Non-variable terms
  if (t instanceof ListTerm) {
    const xs = t.elems;
    let out = null;
    for (let i = 0; i < xs.length; i++) {
      const v = applySubstTerm(xs[i], s);
      if (out) {
        out.push(v);
      } else if (v !== xs[i]) {
        out = xs.slice(0, i);
        out.push(v);
      }
    }
    return out ? new ListTerm(out) : t;
  }

  if (t instanceof OpenListTerm) {
    const xs = t.prefix;
    let newPrefix = null;
    for (let i = 0; i < xs.length; i++) {
      const v = applySubstTerm(xs[i], s);
      if (newPrefix) {
        newPrefix.push(v);
      } else if (v !== xs[i]) {
        newPrefix = xs.slice(0, i);
        newPrefix.push(v);
      }
    }
    const prefixApplied = newPrefix || xs;

    const tailTerm = s[t.tailVar];
    if (tailTerm === undefined) {
      return prefixApplied === xs ? t : new OpenListTerm(prefixApplied, t.tailVar);
    }

    const tailApplied = applySubstTerm(tailTerm, s);
    if (tailApplied instanceof ListTerm) {
      if (prefixApplied.length === 0) return tailApplied;
      return new ListTerm(prefixApplied.concat(tailApplied.elems));
    } else if (tailApplied instanceof OpenListTerm) {
      if (prefixApplied.length === 0) return tailApplied;
      return new OpenListTerm(prefixApplied.concat(tailApplied.prefix), tailApplied.tailVar);
    } else {
      // Non-list tail binding: keep as open list (matches existing behavior).
      return prefixApplied === xs ? t : new OpenListTerm(prefixApplied, t.tailVar);
    }
  }

  if (t instanceof GraphTerm) {
    const xs = t.triples;
    let out = null;
    for (let i = 0; i < xs.length; i++) {
      const v = applySubstTriple(xs[i], s);
      if (out) {
        out.push(v);
      } else if (v !== xs[i]) {
        out = xs.slice(0, i);
        out.push(v);
      }
    }
    return out ? copyQuotedGraphMetadata(t, new GraphTerm(out)) : t;
  }

  return t;
}

function applySubstTriple(tr, s) {
  const s2 = applySubstTerm(tr.s, s);
  const p2 = applySubstTerm(tr.p, s);
  const o2 = applySubstTerm(tr.o, s);
  if (s2 === tr.s && p2 === tr.p && o2 === tr.o) return tr;
  return new Triple(s2, p2, o2);
}

function iriValue(t) {
  return t instanceof Iri ? t.value : null;
}

function unifyOpenWithList(prefix, tailv, ys, subst) {
  if (ys.length < prefix.length) return null;
  let s2 = subst;
  for (let i = 0; i < prefix.length; i++) {
    s2 = unifyTerm(prefix[i], ys[i], s2);
    if (s2 === null) return null;
  }
  const rest = new ListTerm(ys.slice(prefix.length));
  s2 = unifyTerm(new Var(tailv), rest, s2);
  if (s2 === null) return null;
  return s2;
}

function graphTriplesContainVars(triples) {
  for (const tr of triples) {
    if (containsVarTerm(tr.s) || containsVarTerm(tr.p) || containsVarTerm(tr.o)) return true;
  }
  return false;
}

function unifyGraphTriples(xs, ys, subst) {
  // Substituting a free variable can make two statements one, so
  // `{ ?x :p :c . :a :p :c }` equals `{ :a :p :c }` with `?x = :a`.
  // Graphs without one keep their size and pair one-to-one.
  const mayMerge = graphTriplesContainVars(xs) || graphTriplesContainVars(ys);
  if (xs.length !== ys.length && !mayMerge) return null;

  // Fast path: exact same sequence.
  if (triplesListEqual(xs, ys)) return subst;

  // Cheap pruning when both predicates are IRIs.
  const mayPair = (x, y) => !(x.p instanceof Iri && y.p instanceof Iri && x.p.value !== y.p.value);

  if (xs.length === ys.length) {
    // Backtracking match (order-insensitive), *threading* the substitution through.
    const used = new Array(ys.length).fill(false);

    const step = (i, s) => {
      if (i >= xs.length) return s;
      const x = xs[i];

      for (let j = 0; j < ys.length; j++) {
        if (used[j]) continue;
        const y = ys[j];
        if (!mayPair(x, y)) continue;

        const s2 = unifyGraphTriple(x, y, s); // IMPORTANT: use `s`, not {}
        if (s2 === null) continue;

        used[j] = true;
        const s3 = step(i + 1, s2);
        if (s3 !== null) return s3;
        used[j] = false;
      }
      return null;
    };

    const paired = step(0, subst); // IMPORTANT: start from the incoming subst
    // Every one-to-one pairing is also a cover, so only graphs that can
    // merge statements need the wider search.
    if (paired !== null || !mayMerge) return paired;
  }

  // Two sets are equal when each statement of one matches some statement of
  // the other under one substitution: pair every left statement, then cover
  // every right statement left unpaired.
  const covered = new Array(ys.length).fill(0);

  const cover = (i, j, s) => {
    if (i >= xs.length && j >= ys.length) return s;
    if (i >= xs.length && covered[j] > 0) return cover(i, j + 1, s);

    const n = i < xs.length ? ys.length : xs.length;
    for (let k = 0; k < n; k++) {
      const [x, y] = i < xs.length ? [i, k] : [k, j];
      if (!mayPair(xs[x], ys[y])) continue;

      const s2 = unifyGraphTriple(xs[x], ys[y], s);
      if (s2 === null) continue;

      covered[y]++;
      const s3 = i < xs.length ? cover(i + 1, j, s2) : cover(i, j + 1, s2);
      if (s3 !== null) return s3;
      covered[y]--;
    }
    return null;
  };

  return cover(0, 0, subst);
}

// Graph terms are opaque: inside a quoted graph a literal is its lexical form
// and datatype, so `"01"^^xsd:integer` is not `1`.
const GRAPH_UNIFY_OPTS = { boolValueEq: false, intDecimalEq: false, lexical: true };

function unifyGraphTriple(pat, fact, subst) {
  const s1 = unifyTermWithOptions(pat.p, fact.p, subst, GRAPH_UNIFY_OPTS);
  if (s1 === null) return null;
  const s2 = unifyTermWithOptions(pat.s, fact.s, s1, GRAPH_UNIFY_OPTS);
  if (s2 === null) return null;
  return unifyTermWithOptions(pat.o, fact.o, s2, GRAPH_UNIFY_OPTS);
}

// The lexical form and datatype a literal denotes, so the shorthand `1` and
// `true` equal "1"^^xsd:integer and "true"^^xsd:boolean, and "a" equals
// "a"^^xsd:string.
function literalLexicalKey(lit) {
  const v = lit.value;
  if (typeof v !== 'string') return v;
  const [lex, dt] = literalParts(v);
  if (dt !== null) return dt === XSD_NS + 'string' ? normalizeLiteralForTid(v) : `${lex}^^<${dt}>`;
  if (v === 'true' || v === 'false') return `"${v}"^^<${XSD_NS}boolean>`;
  const num = parseNumericLiteralInfo(lit);
  return num ? `"${v}"^^<${num.dt}>` : normalizeLiteralForTid(v);
}

function unifyTerm(a, b, subst) {
  return unifyTermWithOptions(a, b, subst, {
    boolValueEq: true,
    intDecimalEq: false,
  });
}

function unifyTermListAppend(a, b, subst) {
  // Keep list:append behavior: allow integer<->decimal exact equality,
  // but do NOT add boolean-value equivalence (preserves current semantics).
  return unifyTermWithOptions(a, b, subst, {
    boolValueEq: false,
    intDecimalEq: true,
  });
}

function unifyTermWithOptions(a, b, subst, opts) {
  const aRaw = a;
  const bRaw = b;

  a = applySubstTerm(a, subst);
  b = applySubstTerm(b, subst);

  // Normalize rdf:nil IRI to the empty list term, so it unifies with () and
  // list builtins treat it consistently.
  if (a instanceof Iri && a.value === RDF_NIL_IRI) a = EMPTY_LIST_TERM;
  if (b instanceof Iri && b.value === RDF_NIL_IRI) b = EMPTY_LIST_TERM;

  // Variable binding
  if (a instanceof Var) {
    const v = a.name;
    const t = b;
    if (t instanceof Var && t.name === v) return subst;
    if (containsVarTerm(t, v)) return null;
    const s2 = __cloneSubst(subst);
    s2[v] = t;
    return s2;
  }
  if (b instanceof Var) {
    return unifyTermWithOptions(b, a, subst, opts);
  }

  // Fast path: identical atomic term ids (covers IRI, blank, and string/xsd:string equivalence)
  if (a.__tid && b.__tid && a.__tid === b.__tid) return subst;

  // Exact matches
  if (a instanceof Iri && b instanceof Iri && a.value === b.value) return subst;
  if (a instanceof Literal && b instanceof Literal && a.value === b.value) return subst;
  if (a instanceof Blank && b instanceof Blank && a.label === b.label) return subst;

  // Plain string vs xsd:string equivalence
  if (a instanceof Literal && b instanceof Literal) {
    if (literalsEquivalentAsXsdString(a.value, b.value)) return subst;
    if (opts.lexical) return literalLexicalKey(a) === literalLexicalKey(b) ? subst : null;
  }

  // Boolean-value equivalence (ONLY for normal unifyTerm)
  if (opts.boolValueEq && a instanceof Literal && b instanceof Literal) {
    const ai = parseBooleanLiteralInfo(a);
    const bi = parseBooleanLiteralInfo(b);
    if (ai && bi && ai.value === bi.value) return subst;
  }

  // Numeric-value match:
  // - always allow equality when datatype matches (existing behavior)
  // - optionally allow integer<->decimal exact equality (list:append only)
  if (a instanceof Literal && b instanceof Literal) {
    const ai = parseNumericLiteralInfo(a);
    const bi = parseNumericLiteralInfo(b);
    if (ai && bi) {
      if (ai.dt === bi.dt) {
        if (ai.kind === 'bigint' && bi.kind === 'bigint') {
          if (ai.value === bi.value) return subst;
        } else {
          const an = ai.kind === 'bigint' ? Number(ai.value) : ai.value;
          const bn = bi.kind === 'bigint' ? Number(bi.value) : bi.value;
          if (!Number.isNaN(an) && !Number.isNaN(bn) && an === bn) return subst;
        }
      }

      if (opts.intDecimalEq) {
        const intDt = XSD_NS + 'integer';
        const decDt = XSD_NS + 'decimal';
        if ((ai.dt === intDt && bi.dt === decDt) || (ai.dt === decDt && bi.dt === intDt)) {
          const intInfo = ai.dt === intDt ? ai : bi; // bigint
          const decInfo = ai.dt === decDt ? ai : bi; // number + lexStr
          const dec = parseXsdDecimalToBigIntScale(decInfo.lexStr);
          if (dec) {
            const scaledInt = intInfo.value * pow10n(dec.scale);
            if (scaledInt === dec.num) return subst;
          }
        }
      }
    }
  }

  // Open list vs concrete list
  if (a instanceof OpenListTerm && b instanceof ListTerm) {
    return unifyOpenWithList(a.prefix, a.tailVar, b.elems, subst);
  }
  if (a instanceof ListTerm && b instanceof OpenListTerm) {
    return unifyOpenWithList(b.prefix, b.tailVar, a.elems, subst);
  }

  // Open list vs open list
  if (a instanceof OpenListTerm && b instanceof OpenListTerm) {
    if (a.tailVar !== b.tailVar || a.prefix.length !== b.prefix.length) return null;
    let s2 = subst;
    for (let i = 0; i < a.prefix.length; i++) {
      s2 = unifyTermWithOptions(a.prefix[i], b.prefix[i], s2, opts);
      if (s2 === null) return null;
    }
    return s2;
  }

  // List terms
  if (a instanceof ListTerm && b instanceof ListTerm) {
    if (a.elems.length !== b.elems.length) return null;
    let s2 = subst;
    for (let i = 0; i < a.elems.length; i++) {
      s2 = unifyTermWithOptions(a.elems[i], b.elems[i], s2, opts);
      if (s2 === null) return null;
    }
    return s2;
  }

  // Graphs
  if (a instanceof GraphTerm && b instanceof GraphTerm) {
    // Only use alpha-equivalence as a binding-free fast path when both quoted
    // formulas are variable-free after substitution. If unbound variables remain,
    // they may be shared with the outer rule and must unify/bind structurally.
    if (!graphTriplesContainVars(a.triples) && !graphTriplesContainVars(b.triples)) {
      const protectedNamesA = collectProtectedNamesForTerm(aRaw, subst);
      const protectedNamesB = collectProtectedNamesForTerm(bRaw, subst);
      if (
        alphaEqGraphTriples(a.triples, b.triples, {
          protectedVarsA: protectedNamesA.protectedVars,
          protectedVarsB: protectedNamesB.protectedVars,
          protectedBlanksA: protectedNamesA.protectedBlanks,
          protectedBlanksB: protectedNamesB.protectedBlanks,
        })
      ) {
        return subst;
      }
    }
    return unifyGraphTriples(a.triples, b.triples, subst);
  }

  return null;
}

function unifyTriple(pat, fact, subst) {
  // Predicates are usually the cheapest and most selective
  const s1 = unifyTerm(pat.p, fact.p, subst);
  if (s1 === null) return null;

  const s2 = unifyTerm(pat.s, fact.s, s1);
  if (s2 === null) return null;

  const s3 = unifyTerm(pat.o, fact.o, s2);
  return s3;
}

// Strategy: when the substitution is "large" or search depth is high,
// keep only bindings that are still relevant to:
//   - variables appearing in the remaining goals
//   - variables from the original goals (answer vars)
// plus the transitive closure of variables that appear inside kept bindings.
//
// This is semantics-preserving for the ongoing proof state.

// Shared empty candidate list: a goal whose predicate no backward rule heads
// would otherwise allocate one per goal node.
const NO_RULES = Object.freeze([]);

function gcCollectVarsInTerm(t, out) {
  if (t instanceof Var) {
    out.add(t.name);
    return;
  }
  if (t instanceof ListTerm) {
    for (const e of t.elems) gcCollectVarsInTerm(e, out);
    return;
  }
  if (t instanceof OpenListTerm) {
    for (const e of t.prefix) gcCollectVarsInTerm(e, out);
    out.add(t.tailVar);
    return;
  }
  if (t instanceof GraphTerm) {
    for (const tr of t.triples) gcCollectVarsInTriple(tr, out);
    return;
  }
}

function gcCollectVarsInTriple(tr, out) {
  gcCollectVarsInTerm(tr.s, out);
  gcCollectVarsInTerm(tr.p, out);
  gcCollectVarsInTerm(tr.o, out);
}

function gcCollectVarsInGoals(goals, out) {
  for (const g of goals) gcCollectVarsInTriple(g, out);
}

// An atomic term cannot contain a variable, so gcCollectVarsInTerm finds nothing
// in it. Lists, open lists and quoted formulas can, and take the slow path.
function __isAtomicBinding(t) {
  return t instanceof Iri || t instanceof Literal || t instanceof Blank;
}

function gcCompactForGoals(subst, goals, answerVars) {
  const keep = new Set(answerVars);
  gcCollectVarsInGoals(goals, keep);

  const expanded = new Set();
  const queue = Array.from(keep);

  while (queue.length) {
    const v = queue.pop();
    if (expanded.has(v)) continue;
    expanded.add(v);

    const bound = subst[v];
    if (bound === undefined) continue;

    const before = keep.size;
    gcCollectVarsInTerm(bound, keep);
    if (keep.size !== before) {
      for (const nv of keep) {
        if (!expanded.has(nv)) queue.push(nv);
      }
    }
  }

  const out = __emptySubst();
  for (const k of Object.keys(subst)) {
    if (keep.has(k)) out[k] = subst[k];
  }
  return out;
}

// Helpers used by proveGoals() when deferring builtins.
// Pure checks are kept at module scope to avoid per-call allocations.
function __termHasVarOrBlank(t) {
  if (t instanceof Var || t instanceof Blank) return true;
  if (t instanceof ListTerm) return t.elems.some(__termHasVarOrBlank);
  if (t instanceof OpenListTerm) return true;
  if (t instanceof GraphTerm) return t.triples.some(__tripleHasVarOrBlank);
  return false;
}

function __tripleHasVarOrBlank(tr) {
  return __termHasVarOrBlank(tr.s) || __termHasVarOrBlank(tr.p) || __termHasVarOrBlank(tr.o);
}

function __builtinIsSatisfiableWhenFullyUnbound(pIriVal) {
  return MATH_BUILTINS_SATISFIABLE_WHEN_FULLY_UNBOUND.has(pIriVal);
}


// Cost-gated body ordering for forward rules.
//
// A conjunction is evaluated left to right, so a body that opens with unselective
// patterns enumerates their product before any shared variable can prune it. Only
// fact-lookup goals are considered here: a goal that a backward rule could answer
// keeps its written position, because rule selection order is load-bearing for
// termination. The written order is kept unless the estimate says it is
// catastrophically worse, so ordinary programs — and their output order — do not move.
const GOAL_ORDER_MIN_GOALS = 3;
const GOAL_ORDER_MIN_COST = 1e6;
const GOAL_ORDER_MIN_GAIN = 100;

function __orderCandidateTerm(t) {
  return t instanceof Iri || t instanceof Literal || t instanceof Blank || t instanceof Var;
}

function __orderCandidateGoal(tr, backRules) {
  if (!tr || !(tr.p instanceof Iri)) return false;
  if (isBuiltinPred(tr.p)) return false;
  if (backRules.__wildHeadPred && backRules.__wildHeadPred.length) return false;
  if (backRules.__byHeadPred && backRules.__byHeadPred.has(tr.p.__tid)) return false;
  return __orderCandidateTerm(tr.s) && __orderCandidateTerm(tr.o);
}

function __orderTermIsBound(term, bound) {
  if (term instanceof Var) return bound.has(term.name);
  if (term instanceof Blank) return bound.has(term.label);
  return true;
}

function __orderBindTerm(term, bound) {
  if (term instanceof Var) bound.add(term.name);
  else if (term instanceof Blank) bound.add(term.label);
}

// Expected matches for one binding of what is already bound.
function __orderFanout(facts, tr, bound) {
  const pk = tr.p.__tid;
  const all = facts.__byPred.get(pk);
  const extent = all ? all.length : 0;
  if (extent === 0) return 0;

  const sBound = __orderTermIsBound(tr.s, bound);
  const oBound = __orderTermIsBound(tr.o, bound);
  let est = extent;
  if (sBound) {
    const byS = facts.__byPS.get(pk);
    if (byS && byS.size) est = Math.min(est, extent / byS.size);
  }
  if (oBound) {
    const byO = facts.__byPO.get(pk);
    if (byO && byO.size) est = Math.min(est, extent / byO.size);
  }
  if (sBound && oBound) est = Math.min(est, 1);
  return est;
}

function __orderCost(order, facts, boundStart) {
  const bound = new Set(boundStart);
  let card = 1;
  let cost = 0;
  for (let i = 0; i < order.length; i++) {
    const parent = card;
    card *= __orderFanout(facts, order[i], bound);
    cost += Math.max(parent, card);
    __orderBindTerm(order[i].s, bound);
    __orderBindTerm(order[i].o, bound);
    if (card === 0) break;
  }
  return cost;
}

function __reorderBodyForCost(goals, subst, facts, backRules) {
  if (goals.length < GOAL_ORDER_MIN_GOALS) return null;
  for (let i = 0; i < goals.length; i++) {
    if (!__orderCandidateGoal(goals[i], backRules)) return null;
  }

  const boundStart = new Set();
  if (subst) for (const k in subst) if (hasOwn.call(subst, k)) boundStart.add(k);

  const writtenCost = __orderCost(goals, facts, boundStart);
  if (!(writtenCost > GOAL_ORDER_MIN_COST)) return null;

  const bound = new Set(boundStart);
  const remaining = goals.slice();
  const greedy = [];
  while (remaining.length) {
    let bestAt = 0;
    let bestFan = Infinity;
    for (let i = 0; i < remaining.length; i++) {
      const fan = __orderFanout(facts, remaining[i], bound);
      if (fan < bestFan) {
        bestFan = fan;
        bestAt = i;
      }
    }
    const picked = remaining.splice(bestAt, 1)[0];
    __orderBindTerm(picked.s, bound);
    __orderBindTerm(picked.o, bound);
    greedy.push(picked);
  }

  const greedyCost = __orderCost(greedy, facts, boundStart);
  if (greedyCost * GOAL_ORDER_MIN_GAIN > writtenCost) return null;
  return greedy;
}

// Semi-naive pruning for the forward sweep.
//
// A body match in which every goal binds a fact that already existed the last
// time the rule ran was enumerated then, so its head is already known and the
// match can only re-derive it. Those matches are dropped *inside* the naive
// iteration order, so what survives stays in exactly the sequence the full
// sweep would have visited it — the derived facts do not move.
//
// The gate is conservative for the same reasons goal reordering is: a goal a
// backward rule or a builtin could answer has no single fact position to
// attribute, so such a rule keeps the unpruned sweep.
function __deltaEligibleGoals(goals, facts, backRules) {
  if (!goals.length) return false;
  for (let i = 0; i < goals.length; i++) {
    const g = goals[i];
    if (!__orderCandidateGoal(g, backRules)) return false;
    if (__predicateIsMemoized(facts, backRules, g.p)) return false;
  }
  return true;
}

// Could this goal bind a fact at position >= deltaStart? Buckets are appended in
// increasing position, so the last entry answers.
function __goalHasNewFact(facts, goal, deltaStart) {
  const varPred = facts.__varPred;
  if (varPred.length && varPred[varPred.length - 1] >= deltaStart) return true;
  const bucket = facts.__byPred.get(goal.p.__tid);
  return !!(bucket && bucket.length && bucket[bucket.length - 1] >= deltaStart);
}

// restNew[m] — can any of the last m goals bind a new fact? Read at a goal to
// decide whether that goal itself has to bind one.
function __deltaRestNew(goals, facts, deltaStart) {
  const restNew = new Array(goals.length + 1);
  restNew[0] = false;
  for (let m = 1; m <= goals.length; m++) {
    restNew[m] = restNew[m - 1] || __goalHasNewFact(facts, goals[goals.length - m], deltaStart);
  }
  return restNew;
}

function __lowerBoundPos(bucket, lo, hi, want) {
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (bucket[mid] < want) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// Next candidate offset worth trying once one below deltaMin was seen. The old
// positions form a prefix of each bucket, so one binary search skips them all.
function __deltaSkipAhead(candidates, offset, deltaMin) {
  const exactLen = candidates.exactLen;
  if (offset < exactLen) {
    if (candidates.exact.__mixedOrder) return offset + 1;
    return __lowerBoundPos(candidates.exact, offset + 1, exactLen, deltaMin);
  }
  if (candidates.wild.__mixedOrder) return offset + 1;
  return exactLen + __lowerBoundPos(candidates.wild, offset - exactLen + 1, candidates.wildLen, deltaMin);
}

// A goal that cannot terminate is reported here rather than left to V8, which
// aborts on the out-of-memory with a native stack trace and no goal in it.
function __exitSearchLimit(limit, frame) {
  const goal = frame && frame.goal0 ? frame.goal0 : frame && frame.goalsNow && frame.goalsNow[0];
  let where = '';
  if (goal) {
    try {
      where = `\n  deepest goal: ${tripleToN3(goal, __defaultFusePrefixEnv())}`;
    } catch {
      where = '';
    }
  }
  const msg =
    `Backward proof exceeded ${limit} search frames — it is not making progress toward an answer.${where}\n` +
    '  Raise the limit with --max-frames N, or pass 0 to remove it.';
  if (typeof console !== 'undefined' && console && typeof console.error === 'function') console.error(msg);
  __exitReasoning(SEARCH_LIMIT_EXIT_CODE, msg);
}

// With opts.onSolution the caller takes each solution as it is found and gets back
// the count, so an answer set is never held as an array. Callers that omit it get
// the array and behave exactly as before.
function proveGoals(goals, subst, facts, backRules, depth, visited, varGen, maxResults, opts) {
  const onSolution = opts && typeof opts.onSolution === 'function' ? opts.onSolution : null;
  const goalTable = __canLookupGoalMemo(visited) ? __ensureGoalTable(facts, backRules) : null;
  const goalMemoKeyNow = goalTable ? __goalMemoKey(goals, subst, facts, opts) : null;
  if (goalTable && goalTable.entries.has(goalMemoKeyNow)) {
    const cached = goalTable.entries.get(goalMemoKeyNow) || [];
    if (onSolution) {
      const lim = typeof maxResults === 'number' && maxResults > 0 ? maxResults : Infinity;
      let n = 0;
      for (const sol of cached) {
        if (n >= lim) break;
        onSolution({ ...sol });
        n++;
      }
      return n;
    }
    const cloned = __cloneGoalSolutions(cached);
    if (typeof maxResults === 'number' && maxResults > 0 && cloned.length > maxResults)
      return cloned.slice(0, maxResults);
    return cloned;
  }

  // Depth-first search with a single mutable substitution and a trail.
  // This avoids cloning the whole substitution object at each unification step
  // (Prolog-style: bind + trail, then undo on backtrack).
  //
  // IMPORTANT: This implementation is fully iterative (no JS recursion), so
  // extremely deep backward proofs (e.g. examples/ackermann.n3) do not overflow
  // the JavaScript call stack.
  const results = onSolution ? null : [];
  const max = typeof maxResults === 'number' && maxResults > 0 ? maxResults : Infinity;

  // produced replaces results.length so the loop bounds read the same in both modes.
  // Streaming still fills the memo while it stays under the cap, so reuse for
  // ordinary goals is unchanged.
  let produced = 0;
  let memoBuf = onSolution ? [] : null;

  const factsLimit = __factsLimitOf(facts);
  const frameLimit = maxSearchFrames;

  // IMPORTANT: Goal reordering / deferral is only enabled when explicitly
  // requested by the caller (used for forward rules).
  const allowDeferredBuiltins = !!(opts && opts.deferBuiltins);

  const initialGoals = Array.isArray(goals) ? goals.slice() : [];
  const substMut = subst ? __cloneSubst(subst) : {};
  const initialVisited = visited ? visited.slice() : [];

  if (allowDeferredBuiltins) {
    const reordered = __reorderBodyForCost(initialGoals, substMut, facts, backRules);
    if (reordered && reordered.length === initialGoals.length) {
      for (let i = 0; i < initialGoals.length; i++) initialGoals[i] = reordered[i];
    }
  }

  // Computed after any reordering: restNew is indexed by how many goals are
  // still to come, so it has to describe the order that actually runs.
  let deltaStart = 0;
  let deltaRestNew = null;
  if (opts && typeof opts.deltaStart === 'number' && opts.deltaStart > 0) {
    ensureFactIndexes(facts);
    if (__deltaEligibleGoals(initialGoals, facts, backRules)) {
      deltaStart = opts.deltaStart;
      deltaRestNew = __deltaRestNew(initialGoals, facts, deltaStart);
    }
  }

  // Variables from the original goal list (needed by the caller to instantiate conclusions)
  const answerVars = new Set();
  gcCollectVarsInGoals(initialGoals, answerVars);
  if (opts && opts.keepVars) {
    for (const v of opts.keepVars) answerVars.add(v);
  }
  const answerVarList = Array.from(answerVars);

  // Every solution is compacted, so this is the hottest allocation in a
  // saturating run. With no goals left the kept set is the answer variables plus
  // any variables inside their bindings, so when every binding is atomic there
  // is nothing to reach and the answer is just those bindings — no working sets,
  // no reachability walk, no scan of the whole substitution.
  function compactSolution() {
    const out = __emptySubst();
    for (let i = 0; i < answerVarList.length; i++) {
      const v = answerVarList[i];
      const bound = substMut[v];
      if (bound === undefined) continue;
      if (!__isAtomicBinding(bound)) return gcCompactForGoals(substMut, [], answerVars);
      out[v] = bound;
    }
    return out;
  }

  function emitSolution() {
    const sol = compactSolution();
    produced++;
    if (!onSolution) {
      results.push(sol);
      return;
    }
    if (memoBuf) {
      if (memoBuf.length < GOAL_MEMO_MAX_ANSWERS) memoBuf.push(sol);
      else memoBuf = null;
    }
    onSolution(sol);
  }

  // Returns the solution array, or the count when streaming.
  function finish() {
    const collected = onSolution ? memoBuf : results;
    if (goalTable && collected && __canStoreGoalMemo(visited, maxResults, collected.length)) {
      goalTable.entries.set(goalMemoKeyNow, __cloneGoalSolutions(collected));
    }
    return onSolution ? produced : results;
  }

  if (!initialGoals.length) {
    emitSolution();
    return finish();
  }

  // Trail of variable names that were newly bound in substMut.
  const trail = [];

  function applyDeltaToSubst(delta) {
    for (const k in delta) {
      if (!Object.prototype.hasOwnProperty.call(delta, k)) continue;
      const v = delta[k];

      if (Object.prototype.hasOwnProperty.call(substMut, k)) {
        if (!termsEqual(substMut[k], v)) return false;
      } else {
        substMut[k] = v;
        trail.push(k);
      }
    }
    return true;
  }

  function undoTo(mark) {
    for (let i = trail.length - 1; i >= mark; i--) {
      delete substMut[trail[i]];
    }
    trail.length = mark;
  }

  // ---------------------------------------------------------------------------
  // Visited set (loop check) implemented as a trail-backed multiset
  // ---------------------------------------------------------------------------
  // The previous implementation used an array + concat at each step:
  //   visitedForRules = visitedNow.concat([goal0]);
  // which becomes O(n^2) for very deep proofs. Here we use a Map-backed multiset
  // with backtracking support (like the substitution trail).
  const visitedCounts = new Map(); // key -> count
  const visitedTrail = []; // stack of keys in insertion order

  const termKeyCache = typeof WeakMap === 'function' ? new WeakMap() : null;

  function termKeyForVisited(t) {
    if (t instanceof Iri && t.value === RDF_NIL_IRI) return '()';
    if (t instanceof ListTerm && t.elems.length === 0) return '()';

    if (termKeyCache && t && typeof t === 'object') {
      const cached = termKeyCache.get(t);
      if (cached) return cached;
    }

    let out;
    if (t instanceof Var) {
      out = 'V:' + t.name;
    } else if (t instanceof Literal) {
      // Match termsEqual() semantics for booleans and numerics where possible.
      const bi = parseBooleanLiteralInfo(t);
      if (bi) {
        out = 'LB:' + (bi.value ? '1' : '0');
      } else {
        const ni = parseNumericLiteralInfo(t);
        if (ni) {
          if (ni.kind === 'bigint') {
            out = 'LN:' + ni.dt + ':' + ni.value.toString();
          } else if (typeof ni.value === 'number' && Number.isNaN(ni.value)) {
            // NaN is never equal to NaN under termsEqual numeric comparison.
            out = 'L#' + (t.__tid || String(t.value));
          } else {
            out = 'LN:' + ni.dt + ':' + String(ni.value);
          }
        } else {
          out = 'L#' + (t.__tid || String(t.value));
        }
      }
    } else if (t && t.__tid) {
      // Iri / Blank and other atomic interned terms
      out = 'T' + t.__tid;
    } else if (t instanceof ListTerm) {
      out = '[' + t.elems.map(termKeyForVisited).join(',') + ']';
    } else if (t instanceof OpenListTerm) {
      out = '[open:' + t.prefix.map(termKeyForVisited).join(',') + '|tail:' + t.tailVar + ']';
    } else if (t instanceof GraphTerm) {
      out =
        '{' +
        t.triples
          .map((tr) => termKeyForVisited(tr.s) + ' ' + termKeyForVisited(tr.p) + ' ' + termKeyForVisited(tr.o))
          .join(';') +
        '}';
    } else {
      // Fallback (rare)
      out = skolemKeyFromTerm(t);
    }

    if (termKeyCache && t && typeof t === 'object') termKeyCache.set(t, out);
    return out;
  }

  function tripleKeyForVisited(tr) {
    return termKeyForVisited(tr.s) + '\t' + termKeyForVisited(tr.p) + '\t' + termKeyForVisited(tr.o);
  }

  function pushVisitedKey(key) {
    visitedTrail.push(key);
    visitedCounts.set(key, (visitedCounts.get(key) || 0) + 1);
  }

  function undoVisitedKeysTo(mark) {
    for (let i = visitedTrail.length - 1; i >= mark; i--) {
      const k = visitedTrail[i];
      const c = visitedCounts.get(k);
      if (c === 1) visitedCounts.delete(k);
      else visitedCounts.set(k, c - 1);
    }
    visitedTrail.length = mark;
  }

  for (const tr of initialVisited) pushVisitedKey(tripleKeyForVisited(tr));

  // ---------------------------------------------------------------------------
  // In-place unification into the mutable substitution + trail.
  // ---------------------------------------------------------------------------
  function bindVarTrail(varName, t) {
    // t is assumed already substitution-applied (or at least safe to bind).
    if (Object.prototype.hasOwnProperty.call(substMut, varName)) {
      return unifyTermTrail(substMut[varName], t);
    }
    if (t instanceof Var && t.name === varName) return true;
    if (containsVarTerm(t, varName)) return false;
    substMut[varName] = t;
    trail.push(varName);
    return true;
  }

  function unifyOpenWithListTrail(prefix, tailVar, elems) {
    if (prefix.length > elems.length) return false;
    for (let i = 0; i < prefix.length; i++) {
      if (!unifyTermTrail(prefix[i], elems[i])) return false;
    }
    const rest = new ListTerm(elems.slice(prefix.length));
    return bindVarTrail(tailVar, rest);
  }

  function unifyTermTrail(a, b) {
    const aRaw = a;
    const bRaw = b;

    a = applySubstTerm(a, substMut);
    b = applySubstTerm(b, substMut);

    // Normalize rdf:nil IRI to the empty list term, so it unifies with () and
    // list builtins treat it consistently.
    if (a instanceof Iri && a.value === RDF_NIL_IRI) a = EMPTY_LIST_TERM;
    if (b instanceof Iri && b.value === RDF_NIL_IRI) b = EMPTY_LIST_TERM;

    if (a === b) return true;

    // Variable binding
    if (a instanceof Var) return bindVarTrail(a.name, b);
    if (b instanceof Var) return bindVarTrail(b.name, a);

    // Fast path: identical atomic term ids (covers IRI, blank, and string/xsd:string equivalence)
    if (a.__tid && b.__tid && a.__tid === b.__tid) return true;

    // Exact matches
    if (a instanceof Iri && b instanceof Iri && a.value === b.value) return true;
    if (a instanceof Literal && b instanceof Literal && a.value === b.value) return true;
    if (a instanceof Blank && b instanceof Blank && a.label === b.label) return true;

    // Plain string vs xsd:string equivalence
    if (a instanceof Literal && b instanceof Literal) {
      if (literalsEquivalentAsXsdString(a.value, b.value)) return true;
    }

    // Boolean-value equivalence (matches unifyTerm semantics)
    if (a instanceof Literal && b instanceof Literal) {
      const ai = parseBooleanLiteralInfo(a);
      const bi = parseBooleanLiteralInfo(b);
      if (ai && bi && ai.value === bi.value) return true;
    }

    // Numeric-value match (datatype must match; no int<->decimal equivalence here)
    if (a instanceof Literal && b instanceof Literal) {
      const ai = parseNumericLiteralInfo(a);
      const bi = parseNumericLiteralInfo(b);
      if (ai && bi && ai.dt === bi.dt) {
        if (ai.kind === 'bigint' && bi.kind === 'bigint') {
          if (ai.value === bi.value) return true;
        } else {
          const an = ai.kind === 'bigint' ? Number(ai.value) : ai.value;
          const bn = bi.kind === 'bigint' ? Number(bi.value) : bi.value;
          if (!Number.isNaN(an) && !Number.isNaN(bn) && an === bn) return true;
        }
      }
    }

    // Open list vs concrete list
    if (a instanceof OpenListTerm && b instanceof ListTerm) {
      return unifyOpenWithListTrail(a.prefix, a.tailVar, b.elems);
    }
    if (a instanceof ListTerm && b instanceof OpenListTerm) {
      return unifyOpenWithListTrail(b.prefix, b.tailVar, a.elems);
    }

    // Open list vs open list
    if (a instanceof OpenListTerm && b instanceof OpenListTerm) {
      if (a.tailVar !== b.tailVar || a.prefix.length !== b.prefix.length) return false;
      for (let i = 0; i < a.prefix.length; i++) {
        if (!unifyTermTrail(a.prefix[i], b.prefix[i])) return false;
      }
      return true;
    }

    // List terms
    if (a instanceof ListTerm && b instanceof ListTerm) {
      if (a.elems.length !== b.elems.length) return false;
      for (let i = 0; i < a.elems.length; i++) {
        if (!unifyTermTrail(a.elems[i], b.elems[i])) return false;
      }
      return true;
    }

    // Graphs
    if (a instanceof GraphTerm && b instanceof GraphTerm) {
      // Only use alpha-equivalence as a binding-free fast path when both quoted
      // formulas are variable-free after substitution. If unbound variables remain,
      // they may be shared with the outer rule and must unify/bind structurally.
      if (!graphTriplesContainVars(a.triples) && !graphTriplesContainVars(b.triples)) {
        const protectedNamesA = collectProtectedNamesForTerm(aRaw, substMut);
        const protectedNamesB = collectProtectedNamesForTerm(bRaw, substMut);
        if (
          alphaEqGraphTriples(a.triples, b.triples, {
            protectedVarsA: protectedNamesA.protectedVars,
            protectedVarsB: protectedNamesB.protectedVars,
            protectedBlanksA: protectedNamesA.protectedBlanks,
            protectedBlanksB: protectedNamesB.protectedBlanks,
          })
        ) {
          return true;
        }
      }
      const merged = unifyGraphTriples(a.triples, b.triples, substMut);
      if (merged === null) return false;
      const mark = trail.length;
      for (const k in merged) {
        if (!Object.prototype.hasOwnProperty.call(merged, k)) continue;
        if (Object.prototype.hasOwnProperty.call(substMut, k)) continue;
        if (!bindVarTrail(k, merged[k])) {
          undoTo(mark);
          return false;
        }
      }
      return true;
    }

    return false;
  }

  function unifyTripleTrail(pat, fact) {
    // Predicates are usually the cheapest and most selective
    if (!unifyTermTrail(pat.p, fact.p)) return false;
    if (!unifyTermTrail(pat.s, fact.s)) return false;
    if (!unifyTermTrail(pat.o, fact.o)) return false;
    return true;
  }

  // ---------------------------------------------------------------------------
  // Iterative DFS execution
  // ---------------------------------------------------------------------------
  // Frame kinds:
  //  - node: process a goal list
  //  - undo: backtrack to a prior (subst trail mark, visited mark)
  //  - ruleIter: iterate candidate backward rules for one goal
  //  - factIter: iterate candidate facts for one goal
  //  - deltaIter: iterate builtin deltas for one goal
  const stack = [];
  stack.push({
    kind: 'node',
    goalsNow: initialGoals,
    curDepth: depth || 0,
    canDeferBuiltins: allowDeferredBuiltins,
    deferCount: 0,
    anyNew: false,
  });

  while (stack.length && produced < max) {
    if (stack.length > frameLimit) __exitSearchLimit(frameLimit, stack[stack.length - 1]);
    const frame = stack.pop();

    if (frame.kind === 'undo') {
      undoTo(frame.substMark);
      undoVisitedKeysTo(frame.visitedMark);
      continue;
    }

    if (frame.kind === 'memoComplete') {
      frame.entry.computing = false;
      if (frame.entry.unsafe) {
        frame.table.entries.delete(frame.key);
      } else {
        frame.entry.complete = true;
      }
      continue;
    }

    if (frame.kind === 'memoAnswerIter') {
      const answers = frame.entry.answers;
      while (frame.idx < answers.length && produced < max) {
        const answer = answers[frame.idx++];
        const mark = trail.length;
        if (!unifyTripleTrail(frame.goal0, answer)) {
          undoTo(mark);
          continue;
        }

        if (!frame.restGoals.length) {
          emitSolution();
          undoTo(mark);
          if (produced >= max) return finish();
          continue;
        }

        stack.push(frame);
        stack.push({ kind: 'undo', substMark: mark, visitedMark: visitedTrail.length });
        stack.push({
          kind: 'node',
          goalsNow: frame.restGoals,
          curDepth: frame.curDepth + 1,
          canDeferBuiltins: frame.canDeferBuiltins,
          deferCount: 0,
        });
        break;
      }
      continue;
    }

    if (frame.kind === 'deltaIter') {
      const deltas = frame.deltas;
      while (frame.idx < deltas.length && produced < max) {
        const delta = deltas[frame.idx++];
        const mark = trail.length;
        if (!applyDeltaToSubst(delta)) {
          undoTo(mark);
          continue;
        }

        if (!frame.restGoals.length) {
          emitSolution();
          undoTo(mark);
          if (produced >= max) return finish();
          continue;
        }

        // Continue with remaining goals under this delta, then backtrack, then resume delta iteration.
        stack.push(frame);
        stack.push({ kind: 'undo', substMark: mark, visitedMark: visitedTrail.length });
        stack.push({
          kind: 'node',
          goalsNow: frame.restGoals,
          curDepth: frame.curDepth + 1,
          canDeferBuiltins: frame.canDeferBuiltins,
          deferCount: 0,
        });
        break;
      }
      continue;
    }

    if (frame.kind === 'ruleIter') {
      const rules = frame.rules;
      while (frame.idx < rules.length && produced < max) {
        const r = rules[frame.idx++];
        if (r.conclusion.length !== 1) continue;
        const rawHead = r.conclusion[0];
        if (rawHead.p instanceof Iri && rawHead.p.__tid !== frame.goalPtid) continue;

        const rStd = standardizeRule(r, varGen);
        const head = rStd.conclusion[0];

        const mark = trail.length;
        if (!unifyTripleTrail(head, frame.goal0)) {
          undoTo(mark);
          continue;
        }

        // If this goal is already on the ancestor chain, avoid picking rules
        // whose premises would immediately re-enter any already-visited goal.
        // This cheap guard restores completeness for cases like issue #9 while
        // still preventing trivial non-termination in mutually recursive rule
        // cycles.
        if (frame.goalWasVisited && rStd.premise && rStd.premise.length) {
          let hasCycle = false;
          for (let i = 0; i < rStd.premise.length; i++) {
            const premKey = tripleKeyForVisited(applySubstTriple(rStd.premise[i], substMut));
            if (visitedCounts.has(premKey)) {
              hasCycle = true;
              break;
            }
          }
          if (hasCycle) {
            undoTo(mark);
            continue;
          }
        }

        const newGoals = rStd.premise.concat(frame.restGoals);

        const vMark = visitedTrail.length;
        pushVisitedKey(frame.goalKey);

        // Explore the rule body; then undo; then resume trying further rules.
        stack.push(frame);
        stack.push({ kind: 'undo', substMark: mark, visitedMark: vMark });
        stack.push({
          kind: 'node',
          goalsNow: newGoals,
          curDepth: frame.curDepth + 1,
          canDeferBuiltins: false,
          deferCount: 0,
        });
        break;
      }
      continue;
    }

    if (frame.kind === 'factIter') {
      const factsList = frame.factsList;
      const candidates = frame.candidates;
      const isIndexed = !!candidates;

      const iterLen = isIndexed ? candidates.totalLen : Math.min(factsList.length, factsLimit);
      const deltaMin = frame.deltaMin;

      while (frame.idx < iterLen && produced < max) {
        let f;
        let pos;
        if (isIndexed) {
          const idxNow = frame.idx++;
          pos = idxNow < candidates.exactLen ? candidates.exact[idxNow] : candidates.wild[idxNow - candidates.exactLen];
          if (pos < deltaMin) {
            frame.idx = __deltaSkipAhead(candidates, idxNow, deltaMin);
            continue;
          }
          if (pos >= factsLimit) continue;
          f = factsList[pos];
        } else {
          pos = frame.idx++;
          f = factsList[pos];
        }

        const mark = trail.length;
        if (!unifyTripleTrail(frame.goal0, f)) {
          undoTo(mark);
          continue;
        }

        if (!frame.restGoals.length) {
          emitSolution();
          undoTo(mark);
          if (produced >= max) return finish();
          continue;
        }

        // Explore remaining goals; then undo; then resume trying further facts.
        stack.push(frame);
        stack.push({ kind: 'undo', substMark: mark, visitedMark: visitedTrail.length });
        stack.push({
          kind: 'node',
          goalsNow: frame.restGoals,
          curDepth: frame.curDepth + 1,
          canDeferBuiltins: frame.canDeferBuiltins,
          deferCount: 0,
          anyNew: frame.anyNew !== false || pos >= deltaStart,
        });
        break;
      }

      continue;
    }

    // frame.kind === 'node'
    const goalsNow = frame.goalsNow;
    if (!goalsNow.length) {
      emitSolution();
      continue;
    }

    const rawGoal = goalsNow[0];
    let restGoals = goalsNow.length > 1 ? goalsNow.slice(1) : [];

    if (rawGoal && rawGoal.__kind === 'memoStore') {
      __storePredicateMemoAnswer(rawGoal.entry, rawGoal.goal, substMut);
      if (rawGoal.stop && restGoals.length === 0) continue;
      stack.push({
        kind: 'node',
        goalsNow: restGoals,
        curDepth: frame.curDepth,
        canDeferBuiltins: frame.canDeferBuiltins,
        deferCount: 0,
      });
      continue;
    }

    const goal0 = applySubstTriple(rawGoal, substMut);

    // 1) Builtins
    const goalPredicateIri = goal0.p instanceof Iri ? goal0.p.value : null;
    const isRdfFirstOrRest = goalPredicateIri === RDF_NS + 'first' || goalPredicateIri === RDF_NS + 'rest';
    const shouldTreatAsBuiltin =
      isBuiltinPred(goal0.p) &&
      !(
        isRdfFirstOrRest &&
        !(goal0.s instanceof ListTerm || goal0.s instanceof OpenListTerm || goal0.s instanceof Var)
      );

    if (shouldTreatAsBuiltin) {
      const remaining = max - produced;
      if (remaining <= 0) continue;
      const builtinMax = Number.isFinite(remaining) && !restGoals.length ? remaining : undefined;

      const builtinGoalForEval = goalPredicateIri === LOG_NS + 'rawType' ? rawGoal : goal0;
      const builtinSubstForEval = goalPredicateIri === LOG_NS + 'rawType' ? substMut : __emptySubst();
      let deltas = evalBuiltin(
        builtinGoalForEval,
        builtinSubstForEval,
        facts,
        backRules,
        frame.curDepth,
        varGen,
        builtinMax,
      );

      const dc = typeof frame.deferCount === 'number' ? frame.deferCount : 0;
      const builtinDeltasAreVacuous = deltas.length > 0 && deltas.every((d) => Object.keys(d).length === 0);

      if (
        frame.canDeferBuiltins &&
        (!deltas.length || builtinDeltasAreVacuous) &&
        restGoals.length &&
        __tripleHasVarOrBlank(goal0) &&
        dc < goalsNow.length
      ) {
        // Rotate this goal to the end and try others first.
        stack.push({
          kind: 'node',
          goalsNow: restGoals.concat([rawGoal]),
          curDepth: frame.curDepth,
          canDeferBuiltins: frame.canDeferBuiltins,
          deferCount: dc + 1,
        });
        continue;
      }

      const subjectAndObjectAreFullyUnbound =
        (goal0.s instanceof Var || goal0.s instanceof Blank) && (goal0.o instanceof Var || goal0.o instanceof Blank);

      if (
        frame.canDeferBuiltins &&
        !deltas.length &&
        __builtinIsSatisfiableWhenFullyUnbound(goalPredicateIri) &&
        subjectAndObjectAreFullyUnbound &&
        (!restGoals.length || dc >= goalsNow.length)
      ) {
        deltas = [__emptySubst()];
      }

      if (deltas.length) {
        stack.push({
          kind: 'deltaIter',
          deltas,
          idx: 0,
          restGoals,
          curDepth: frame.curDepth,
          canDeferBuiltins: frame.canDeferBuiltins,
        });
      }
      continue;
    }

    // 2) Loop check for backward reasoning
    //
    // A strict ancestor loop check ("if visited then fail") is fast but
    // incomplete. It breaks common Horn patterns where a goal appears again in
    // a sibling branch and can still succeed via a different (non-cyclic) rule.
    //
    // Example (issue #9):
    //   Human <= Woman.
    //   Animal <= Human.
    //   label <= Human, Animal.
    // While proving Animal we need to re-prove Human, even though Human is an
    // ancestor goal. EYE succeeds; a strict loop check prunes it.
    //
    // We therefore *allow* re-entering a visited goal, but when a goal is
    // already visited we avoid applying backward rules whose premises would
    // immediately re-enter any visited goal again (a cheap cycle guard).
    let memoCompleteFrame = null;
    let memoReplayFrame = null;
    if (__predicateIsMemoized(facts, backRules, goal0.p)) {
      const memoKey = __predicateMemoKey(goal0);
      if (memoKey !== null) {
        const memoEntry = __getPredicateMemoEntry(facts, backRules, memoKey);
        if (memoEntry.complete) {
          stack.push({
            kind: 'memoAnswerIter',
            entry: memoEntry,
            idx: 0,
            goal0,
            restGoals,
            curDepth: frame.curDepth,
            canDeferBuiltins: frame.canDeferBuiltins,
          });
          continue;
        }
        if (!memoEntry.computing && __canStorePredicateMemo(maxResults)) {
          memoEntry.computing = true;
          const table = __ensurePredicateMemoTable(facts, backRules);
          memoReplayFrame = {
            kind: 'memoAnswerIter',
            entry: memoEntry,
            idx: 0,
            goal0,
            restGoals,
            curDepth: frame.curDepth,
            canDeferBuiltins: frame.canDeferBuiltins,
          };
          memoCompleteFrame = { kind: 'memoComplete', entry: memoEntry, table, key: memoKey };
          restGoals = [{ __kind: 'memoStore', entry: memoEntry, goal: rawGoal, stop: true }];
        }
      }
    }

    // Nothing bound so far is new, and no goal still to come can bind a new
    // fact, so this goal has to: any match it completes with an old fact was
    // already enumerated on an earlier sweep.
    // `=== false` on purpose: a frame that never carried the flag (a backward
    // rule body, a deferred builtin) reads as "assume something is new" and so
    // keeps the unpruned sweep.
    const deltaMin =
      deltaRestNew !== null &&
      frame.anyNew === false &&
      restGoals.length < deltaRestNew.length &&
      !deltaRestNew[restGoals.length]
        ? deltaStart
        : 0;

    // 3) Backward rules (indexed by head predicate) — explored first
    if (goal0.p instanceof Iri) {
      if (memoReplayFrame) stack.push(memoReplayFrame);
      if (memoCompleteFrame) stack.push(memoCompleteFrame);
      ensureBackRuleIndexes(backRules);
      const byHeadRules = backRules.__byHeadPred.get(goal0.p.__tid);
      const wildRules = backRules.__wildHeadPred;
      const candRules =
        byHeadRules === undefined && wildRules.length === 0
          ? NO_RULES
          : (byHeadRules || []).concat(wildRules);

      // facts should be tried *after* rules; push fact iterator first (below rules on the stack)
      const candidates = candidateFacts(facts, goal0);
      stack.push({
        kind: 'factIter',
        factsList: facts,
        candidates,
        idx: 0,
        goal0,
        restGoals,
        curDepth: frame.curDepth,
        canDeferBuiltins: frame.canDeferBuiltins,
        deltaMin,
        anyNew: frame.anyNew,
      });

      // Then push rule iterator
      if (candRules.length) {
        const goalKey = tripleKeyForVisited(goal0);
        stack.push({
          kind: 'ruleIter',
          rules: candRules,
          idx: 0,
          goal0,
          restGoals,
          curDepth: frame.curDepth,
          goalKey,
          goalPtid: goal0.p.__tid,
          goalWasVisited: visitedCounts.has(goalKey),
        });
      }
    } else {
      if (memoReplayFrame) stack.push(memoReplayFrame);
      if (memoCompleteFrame) stack.push(memoCompleteFrame);
      // No IRI predicate: rule indexing doesn't apply; only try all facts.
      stack.push({
        kind: 'factIter',
        factsList: facts,
        candidates: null,
        idx: 0,
        goal0,
        restGoals,
        curDepth: frame.curDepth,
        canDeferBuiltins: frame.canDeferBuiltins,
        deltaMin: 0,
        anyNew: frame.anyNew,
      });
    }
  }

  return finish();
}


// Reconstruct one backward proof for N3 proof output. This is intentionally
// called only by renderProofDocument(), so normal reasoning does not pay for it.
function __proofTripleKey(tr) {
  if (!tr) return '';
  return `${skolemKeyFromTerm(tr.s)}\t${skolemKeyFromTerm(tr.p)}\t${skolemKeyFromTerm(tr.o)}`;
}

function __copyProofSource(from, to) {
  if (from && to && Object.prototype.hasOwnProperty.call(from, '__source')) {
    __defineHiddenValue(to, '__source', from.__source);
  }
  return to;
}

function __annotateProofVarSourceNames(rule) {
  if (!rule) return rule;
  const sourceNames = Object.create(null);
  for (const name of varsInRule(rule)) {
    const m = /^(.*)__\d+$/.exec(name);
    sourceNames[name] = m ? m[1] : name;
  }
  __defineHiddenValue(rule, '__proofVarSourceNames', sourceNames);
  return rule;
}

function findBackwardProofForGoal(goal, facts, backRules, opts = {}) {
  const maxDepth = Number.isInteger(opts.maxDepth) && opts.maxDepth >= 0 ? opts.maxDepth : 64;
  const varGen = Array.isArray(opts.varGen) ? opts.varGen : [1];
  const visited = opts.visited instanceof Set ? opts.visited : new Set();
  const factList = Array.isArray(facts) ? facts : [];
  const ruleList = Array.isArray(backRules) ? backRules : [];

  function matchingBaseFact(g) {
    const candidates = g && g.p instanceof Iri ? candidateFacts(factList, g) : null;
    const total = candidates ? candidates.totalLen : factList.length;
    for (let i = 0; i < total; i++) {
      let f;
      if (candidates) {
        if (i < candidates.exactLen) f = factList[candidates.exact[i]];
        else f = factList[candidates.wild[i - candidates.exactLen]];
      } else {
        f = factList[i];
      }
      if (unifyTriple(g, f, __emptySubst()) !== null) return f;
    }
    return null;
  }

  function builtinProof(g) {
    if (!(g && isBuiltinPred(g.p))) return null;
    return { kind: 'builtin', fact: g, builtin: g.p };
  }

  function solve(g, depth) {
    if (!g || depth > maxDepth) return null;

    const base = matchingBaseFact(g);
    if (base) return { kind: 'fact', fact: base, source: base.__source };

    const builtin = builtinProof(g);
    if (builtin) return builtin;

    if (!(g.p instanceof Iri)) return null;
    const gKey = __proofTripleKey(g);
    if (visited.has(gKey)) return null;
    visited.add(gKey);

    try {
      ensureBackRuleIndexes(ruleList);
      const candRules = (ruleList.__byHeadPred.get(g.p.__tid) || []).concat(ruleList.__wildHeadPred);
      for (const r of candRules) {
        if (!r || !Array.isArray(r.conclusion) || r.conclusion.length !== 1) continue;
        const rawHead = r.conclusion[0];
        if (rawHead.p instanceof Iri && rawHead.p.__tid !== g.p.__tid) continue;

        const rStd = __annotateProofVarSourceNames(__copyProofSource(r, standardizeRule(r, varGen)));
        const head = rStd.conclusion[0];
        const s0 = unifyTriple(head, g, __emptySubst());
        if (s0 === null) continue;

        const solutions = proveGoals(rStd.premise, s0, factList, ruleList, depth + 1, [], varGen, 1, {
          keepVars: varsInRule(rStd),
          deferBuiltins: true,
        });
        if (!solutions.length) continue;

        const subst = solutions[0];
        const fact = applySubstTriple(head, subst);
        const premises = rStd.premise.map((prem) => applySubstTriple(prem, subst));
        const df = new DerivedFact(fact, rStd, premises, __cloneSubst(subst));
        const children = premises.map((prem) => builtinProof(prem) || solve(prem, depth + 1));
        return { kind: 'rule', df, children };
      }
    } finally {
      visited.delete(gKey);
    }

    return null;
  }

  return solve(goal, 0);
}

// ===========================================================================
// Forward chaining to fixpoint
// ===========================================================================

function __defaultFusePrefixEnv() {
  return {
    shrinkIri() {
      return null;
    },
  };
}

function __serializeFuseFormulaTriples(triples, prefixes) {
  if (!Array.isArray(triples) || triples.length === 0) return '{ }';
  return `{
${triples.map((tr) => `  ${tripleToN3(tr, prefixes)}`).join('\n')}
}`;
}

function __serializeFuseRule(rule, prefixes, subst /* optional */) {
  const pref = prefixes && typeof prefixes.shrinkIri === 'function' ? prefixes : __defaultFusePrefixEnv();
  const premise = Array.isArray(rule.premise)
    ? subst
      ? rule.premise.map((tr) => applySubstTriple(tr, subst))
      : rule.premise
    : [];

  const premiseText = premise.length ? __serializeFuseFormulaTriples(premise, pref) : 'true';

  let headText = 'true';
  if (rule.isFuse) {
    headText = 'false';
  } else if (rule.__dynamicConclusionTerm) {
    const dyn = subst ? applySubstTerm(rule.__dynamicConclusionTerm, subst) : rule.__dynamicConclusionTerm;
    headText = termToN3(dyn, pref);
  } else {
    const conclusion = Array.isArray(rule.conclusion)
      ? subst
        ? rule.conclusion.map((tr) => applySubstTriple(tr, subst))
        : rule.conclusion
      : [];
    headText = conclusion.length ? __serializeFuseFormulaTriples(conclusion, pref) : 'true';
  }

  const arrow = rule.isForward === false ? '<=' : '=>';
  return `${premiseText} ${arrow} ${headText} .`;
}

// Only the CLI may end the process on a fuse or search limit. Library callers
// (reasonStream, runAsync, ...) get a thrown error carrying the exit code.
let __exitProcessOnFatal = false;

function __triggerFuse(rule, prefixes, subst /* optional */, extraNote /* optional */) {
  const lines = ['# Inference fuse triggered.'];
  if (extraNote) lines.push(`# ${extraNote}`);

  const schematic = __serializeFuseRule(rule, prefixes, null);
  lines.push('# Fired rule:');
  for (const line of schematic.split(/\r?\n/)) lines.push('#   ' + line);

  if (subst) {
    const instantiated = __serializeFuseRule(rule, prefixes, subst);
    if (instantiated !== schematic) {
      lines.push('# Matched instance:');
      for (const line of instantiated.split(/\r?\n/)) lines.push('#   ' + line);
    }
  }

  const report = lines.join('\n');
  if (__exitProcessOnFatal) console.log(report);
  __exitReasoning(INFERENCE_FUSE_EXIT_CODE, report);
}

function __exitReasoning(code, message /* optional */) {
  if (__exitProcessOnFatal && typeof process !== 'undefined' && process && typeof process.exit === 'function') {
    process.exit(code);
    return;
  }

  const err = new Error(message || `Process exited with code ${code}`);
  err.__eyelingExit = true;
  err.code = code;
  throw err;
}

function forwardChain(facts, forwardRules, backRules, onDerived /* optional */, opts = {}) {
  enterReasoningRun();
  try {
    const memoizedPredicates = __extractLogMemoizeDeclarations(facts);
    __attachMemoizedPredicates(facts, memoizedPredicates);
    __attachMemoizedPredicates(backRules, memoizedPredicates);

    ensureFactIndexes(facts);
    ensureBackRuleIndexes(backRules);

    const goalTable = __makeGoalTable();
    __attachGoalTable(facts, goalTable);
    __attachGoalTable(backRules, goalTable);

    const captureExplanations = !(opts && opts.captureExplanations === false);
    const collectDerived = !(opts && opts.collectDerived === false);
    const hasDerivedCallback = typeof onDerived === 'function';
    const derivedForward = [];
    const varGen = [0];
    const skCounter = [0];

    // Rule-key sets are only needed if a program actually derives rule-producing
    // triples. Building them eagerly is expensive on large static rule sets, so
    // dynamic-promotion sites create them lazily before duplicate checks.

    // Cache head blank-node skolemization per (rule firing, head blank label).
    // This prevents repeatedly generating fresh _:sk_N blanks for the *same*
    // rule+substitution instance across outer fixpoint iterations.
    const headSkolemCache = new Map();

    // Pre-compute per-rule metadata once (new forward rules are prepared on insertion).
    for (let i = 0; i < forwardRules.length; i++) __prepareForwardRule(forwardRules[i]);

    // Make rules visible to introspection builtins
    backRules.__allForwardRules = forwardRules;
    backRules.__allBackwardRules = backRules;

    // Closure level counter used by log:collectAllIn/log:forAllIn priority gating.
    // Level 0 means "no frozen snapshot" (during Phase A of each outer iteration).
    let scopedClosureLevel = 0;

    // Scan known rules for the maximum requested closure priority in scoped log:* goals.
    let maxScopedClosurePriorityNeeded = Math.max(
      __computeMaxScopedClosurePriorityNeeded(forwardRules, backRules),
      __computeForwardRuleScopedStrata(forwardRules),
    );

    // Conservative fast-skip for forward rules that cannot possibly succeed
    // until a scoped snapshot exists (or a given closure level is reached).
    // Helper functions are module-scoped: __computeForwardRuleScopedSkipInfo, etc.
    function setScopedSnapshot(snap, level) {
      __setHiddenWritable(facts, '__scopedSnapshot', snap);
      __setHiddenWritable(facts, '__scopedClosureLevel', level);
    }

    function makeScopedSnapshot() {
      const snap = facts.slice();
      cloneFactIndexesForSnapshot(facts, snap);
      __defineHiddenWritable(snap, '__scopedSnapshot', snap);
      // Propagate closure level so nested scoped builtins can see it.
      __defineHiddenWritable(snap, '__scopedClosureLevel', scopedClosureLevel);
      return snap;
    }

    function __skipForwardRuleNow(r) {
      // Skip forward rules that are guaranteed to "delay" due to scoped
      // builtins (log:collectAllIn / log:forAllIn / log:includes / log:notIncludes)
      // until a snapshot exists (and a certain closure level is reached).
      // This prevents expensive proofs that will definitely fail in Phase A
      // and in early closure levels.
      const info = r.__scopedStratumInfo || r.__scopedSkipInfo;
      if (info && info.needsSnap) {
        const snapHere = facts.__scopedSnapshot || null;
        const lvlHere = (facts && typeof facts.__scopedClosureLevel === 'number' && facts.__scopedClosureLevel) || 0;
        if (!snapHere) return true;
        if (info.exactLevel) {
          if (lvlHere !== info.requiredLevel) return true;
        } else if (lvlHere < info.requiredLevel) {
          return true;
        }
      }

      // Optimization: if the rule head is **structurally ground** (no vars anywhere, even inside
      // quoted formulas) and has no head blanks, then the head does not depend on which body
      // solution we pick. In that case, we only need *one* proof of the body, and once all head
      // triples are already known we can skip proving the body entirely.
      const headIsStrictGround = r.__headIsStrictGround;
      if (headIsStrictGround) {
        let allKnown = true;
        for (const tr of r.conclusion) {
          if (!hasFactIndexed(facts, tr)) {
            allKnown = false;
            break;
          }
        }
        if (allKnown) return true;
      }

      return false;
    }

    function __emitForwardRuleSolution(r, ruleIndex, s) {
      let changedHere = false;
      let rulesChanged = false;

      // IMPORTANT: one skolem map per *rule firing*.  Instantiate premise
      // triples and build the firing key lazily: normal CLI runs do not capture
      // proof records, and most rules have no explicit head blanks, so the eager
      // work was pure allocation on large forward chains.
      const skMap = {};
      let instantiatedPremises = null;
      function getInstantiatedPremises() {
        if (instantiatedPremises === null) instantiatedPremises = r.premise.map((b) => applySubstTriple(b, s));
        return instantiatedPremises;
      }

      // Support "dynamic" rule heads where the consequent is a term that
      // (after substitution) evaluates to a quoted formula.
      // Example: { :a :b ?C } => ?C.
      let dynamicHeadTriples = null;
      let headBlankLabelsHere = r.headBlankLabels;
      if (r.__dynamicConclusionTerm) {
        const dynTerm = applySubstTerm(r.__dynamicConclusionTerm, s);

        // Allow dynamic fuses: ... => ?X. where ?X becomes false
        if (dynTerm instanceof Literal && dynTerm.value === 'false') {
          __triggerFuse(r, opts && opts.prefixes, s, 'Dynamic head resolved to false.');
        }

        const dynTriples = __graphTriplesOrTrue(dynTerm);
        dynamicHeadTriples = dynTriples !== null ? dynTriples : [];

        // If the dynamic head contains explicit blank nodes, treat them as
        // head blanks for skolemization.
        const dynHeadBlankLabels =
          dynamicHeadTriples && dynamicHeadTriples.length ? collectBlankLabelsInTriples(dynamicHeadTriples) : null;
        if (dynHeadBlankLabels && dynHeadBlankLabels.size) {
          headBlankLabelsHere = new Set([...headBlankLabelsHere, ...dynHeadBlankLabels]);
        }
      }

      const headPatterns =
        dynamicHeadTriples && dynamicHeadTriples.length ? r.conclusion.concat(dynamicHeadTriples) : r.conclusion;

      // Head blanks must be keyed on the *head's own* instantiated content, not on
      // the full instantiated body: two firings can bind different values for
      // premise-only variables (e.g. which subject matched an existential body
      // pattern) while still producing an identical instantiated head. In that
      // case a single existential witness suffices, so the head blank must come
      // out identical too (matching eye/romeo output) instead of minting a fresh
      // one per firing.
      const instantiatedHeadTriples =
        headBlankLabelsHere && headBlankLabelsHere.size ? headPatterns.map((cpat) => applySubstTriple(cpat, s)) : null;
      let headInstanceKey = null;
      function getHeadInstanceKey() {
        if (headInstanceKey === null) headInstanceKey = __firingKey(ruleIndex, instantiatedHeadTriples);
        return headInstanceKey;
      }

      for (let __hi = 0; __hi < headPatterns.length; __hi++) {
        const cpat = headPatterns[__hi];
        const instantiated = instantiatedHeadTriples ? instantiatedHeadTriples[__hi] : applySubstTriple(cpat, s);

        const subj = instantiated.s;
        const obj = instantiated.o;

        const subjIsGraph = subj instanceof GraphTerm;
        const objIsGraph = obj instanceof GraphTerm;
        const subjIsTrue = subj instanceof Literal && subj.value === 'true';
        const objIsTrue = obj instanceof Literal && obj.value === 'true';
        const objIsFalse = obj instanceof Literal && obj.value === 'false';

        const isFwRuleTriple =
          isLogImplies(instantiated.p) && (subjIsGraph || subjIsTrue) && (objIsGraph || objIsTrue || objIsFalse);

        const isBwRuleTriple =
          isLogImpliedBy(instantiated.p) &&
          ((subjIsGraph && objIsGraph) || (subjIsGraph && objIsTrue) || (subjIsTrue && objIsGraph));

        if (isFwRuleTriple || isBwRuleTriple) {
          if (!hasFactIndexed(facts, instantiated)) {
            pushFactIndexed(facts, instantiated);
            const df = makeDerivedRecord(instantiated, r, getInstantiatedPremises, s, captureExplanations);
            if (collectDerived) derivedForward.push(df);
            if (hasDerivedCallback) onDerived(df);
            changedHere = true;
          }

          // Promote rule-producing triples to live rules, treating literal true as {}
          // and literal false as a fuse head.
          if (isFwRuleTriple) {
            // A rule the engine generates here is in no document, so it gets
            // no source: carrying the producing rule's would make a proof
            // cite a position that holds a different rule. A proof carries
            // such a rule itself instead (see `ruleReference`).
            const newRule = __makeRuleFromTerms(subj, obj, true);
            __prepareForwardRule(newRule);

            const key = __ruleKey(
              newRule.isForward,
              newRule.isFuse,
              newRule.premise,
              newRule.conclusion,
              newRule.__dynamicConclusionTerm || null,
            );
            const forwardRuleKeySet = __ensureRuleKeySet(forwardRules);
            if (!forwardRuleKeySet.has(key)) {
              forwardRuleKeySet.add(key);
              forwardRules.push(newRule);
              rulesChanged = true;
            }
          } else if (isBwRuleTriple) {
            const newRule = __makeRuleFromTerms(subj, obj, false);

            const key = __ruleKey(
              newRule.isForward,
              newRule.isFuse,
              newRule.premise,
              newRule.conclusion,
              newRule.__dynamicConclusionTerm || null,
            );
            const backRuleKeySet = __ensureRuleKeySet(backRules);
            if (!backRuleKeySet.has(key)) {
              backRuleKeySet.add(key);
              backRules.push(newRule);
              indexBackRule(backRules, newRule);
              rulesChanged = true;
            }
          }

          continue; // skip normal fact handling
        }

        // Only skolemize blank nodes that occur explicitly in the rule head
        const inst =
          headBlankLabelsHere && headBlankLabelsHere.size
            ? skolemizeTripleForHeadBlanks(
                instantiated,
                headBlankLabelsHere,
                skMap,
                skCounter,
                getHeadInstanceKey(),
                headSkolemCache,
              )
            : instantiated;

        if (!isGroundTriple(inst)) continue;
        if (hasFactIndexed(facts, inst)) continue;

        pushFactIndexed(facts, inst);
        const df = makeDerivedRecord(inst, r, getInstantiatedPremises, s, captureExplanations);
        if (collectDerived) derivedForward.push(df);
        if (hasDerivedCallback) onDerived(df);

        changedHere = true;
      }

      return { changedHere, rulesChanged };
    }

    function runFixpoint() {
      let anyChange = false;
      let agendaIndex = makeSinglePremiseAgendaIndex(forwardRules, backRules);
      let agendaCursor = 0;
      // facts.length when each rule last swept its body. Everything below that
      // point it has already seen, so a match built only from those positions
      // cannot conclude anything the sweep has not concluded.
      const sweptAt = new Map();

      while (true) {
        let changed = false;

        while (agendaCursor < facts.length && agendaIndex.size) {
          const fact = facts[agendaCursor++];
          const candidates = getSinglePremiseAgendaCandidates(agendaIndex, fact);
          if (!candidates) continue;

          const total = candidates.exactLen + candidates.wildLen;
          for (let ci = 0; ci < total; ci++) {
            const entry = ci < candidates.exactLen ? candidates.exact[ci] : candidates.wild[ci - candidates.exactLen];
            const r = entry.rule;
            if (entry.needsSkipCheck && __skipForwardRuleNow(r)) continue;

            let s;
            if (entry.fastSubjectVar !== null) {
              s = __emptySubst();
              s[entry.fastSubjectVar] = fact.s;
            } else if (entry.fastObjectVar !== null) {
              s = __emptySubst();
              s[entry.fastObjectVar] = fact.o;
            } else {
              s = unifyTriple(entry.goal, fact, __emptySubst());
              if (s === null) continue;
            }

            const outcome = __emitForwardRuleSolution(r, entry.ruleIndex, s);
            if (outcome.rulesChanged) {
              maxScopedClosurePriorityNeeded = Math.max(
                __computeMaxScopedClosurePriorityNeeded(forwardRules, backRules),
                __computeForwardRuleScopedStrata(forwardRules),
              );
              agendaIndex = makeSinglePremiseAgendaIndex(forwardRules, backRules);
              agendaCursor = 0;
            }
            if (outcome.changedHere) {
              changed = true;
              anyChange = true;
            }
          }
        }

        for (let i = 0; i < forwardRules.length; i++) {
          const r = forwardRules[i];
          if (agendaIndex.indexed.has(r)) continue;
          if ((r.__needsForwardSkipCheck || (r.__scopedStratumInfo && r.__scopedStratumInfo.needsSnap)) && __skipForwardRuleNow(r)) continue;

          const headIsStrictGround = r.__headIsStrictGround;
          const maxSols = r.isFuse || headIsStrictGround ? 1 : undefined;
          // Enable builtin deferral / goal reordering for forward rules only.
          // This keeps forward-chaining conjunctions order-insensitive while
          // preserving left-to-right evaluation inside backward rules (<=),
          // which is important for termination on some programs (e.g., dijkstra).
          const proveOpts = { deferBuiltins: true };

          // A fuse only needs to know that the body holds, and it reports the
          // witness, so it keeps the array path — maxSols is 1.
          if (r.isFuse) {
            const sols = proveGoals(r.premise, null, facts, backRules, 0, null, varGen, maxSols, proveOpts);
            if (sols.length) {
              __triggerFuse(r, opts && opts.prefixes, sols[0]);
            }
            continue;
          }

          const sweptBefore = sweptAt.get(r);
          sweptAt.set(r, facts.length);
          if (sweptBefore !== undefined && sweptBefore > 0) proveOpts.deltaStart = sweptBefore;

          // Stream the body: a rule's peak is the closure plus one substitution
          // instead of the closure plus every substitution the body admits.
          proveOpts.onSolution = (s) => {
            const outcome = __emitForwardRuleSolution(r, i, s);
            if (outcome.rulesChanged) {
              maxScopedClosurePriorityNeeded = Math.max(
                __computeMaxScopedClosurePriorityNeeded(forwardRules, backRules),
                __computeForwardRuleScopedStrata(forwardRules),
              );
              agendaIndex = makeSinglePremiseAgendaIndex(forwardRules, backRules);
              agendaCursor = 0;
            }
            if (outcome.changedHere) {
              changed = true;
              anyChange = true;
            }
          };
          __pinFacts(facts, facts.length);
          try {
            proveGoals(r.premise, null, facts, backRules, 0, null, varGen, maxSols, proveOpts);
          } finally {
            __unpinFacts(facts);
          }
        }

        if (!changed) {
          if (agendaCursor < facts.length && agendaIndex.size) continue;
          break;
        }
      }

      return anyChange;
    }

    while (true) {
      // Phase A: scoped builtins disabled => they “delay” (fail) during saturation
      setScopedSnapshot(null, 0);
      const changedA = runFixpoint();

      // Rules may have been added dynamically (rule-producing triples), possibly
      // introducing scoped builtins and/or higher closure priorities.
      maxScopedClosurePriorityNeeded = Math.max(
        __computeMaxScopedClosurePriorityNeeded(forwardRules, backRules),
        __computeForwardRuleScopedStrata(forwardRules),
      );

      // If there are no scoped builtins in the entire program, Phase B is pure
      // overhead: it would just re-run the forward fixpoint and can double the
      // cost of expensive "query-like" forward rules.
      if (maxScopedClosurePriorityNeeded === 0) break;

      // Freeze saturated scope
      scopedClosureLevel += 1;
      const snap = makeScopedSnapshot();

      // Phase B: scoped builtins enabled, but they query only `snap`
      setScopedSnapshot(snap, scopedClosureLevel);
      const changedB = runFixpoint();

      // Phase B can also derive rule-producing triples.
      maxScopedClosurePriorityNeeded = Math.max(
        __computeMaxScopedClosurePriorityNeeded(forwardRules, backRules),
        __computeForwardRuleScopedStrata(forwardRules),
      );

      if (!changedA && !changedB && scopedClosureLevel >= maxScopedClosurePriorityNeeded) break;
    }

    setScopedSnapshot(null, 0);

    return derivedForward;
  } finally {
    exitReasoningRun();
  }
}

// ---------------------------------------------------------------------------
// log:query output selection
// ---------------------------------------------------------------------------
// A top-level directive of the form:
//   { premise } log:query { conclusion }.
// does not add facts to the closure. Instead, when one or more such directives
// are present in the input, eyeling outputs only the **unique instantiated**
// conclusion triples for each solution of the premise (similar to a forward
// rule head projection).

function __tripleKeyForOutput(tr) {
  // Use a canonical structural encoding (covers lists and quoted graphs).
  // Note: this is used only for de-duplication of output triples.
  return skolemKeyFromTerm(tr.s) + '\t' + skolemKeyFromTerm(tr.p) + '\t' + skolemKeyFromTerm(tr.o);
}

function __withScopedSnapshotForQueries(facts, fn) {
  // Some scoped log:* builtins "delay" unless a frozen snapshot exists.
  // After forwardChain completes, we create a snapshot of the saturated
  // closure so query premises can use scoped builtins reliably.
  const oldSnap = hasOwn.call(facts, '__scopedSnapshot') ? facts.__scopedSnapshot : undefined;
  const oldLvl = hasOwn.call(facts, '__scopedClosureLevel') ? facts.__scopedClosureLevel : undefined;

  // Create a frozen snapshot of the saturated closure.
  const snap = facts.slice();
  ensureFactIndexes(snap);
  __defineHiddenWritable(snap, '__scopedSnapshot', snap);
  __defineHiddenWritable(snap, '__scopedClosureLevel', Number.MAX_SAFE_INTEGER);

  // Ensure the live facts array exposes the snapshot/level for builtins.
  __setHiddenWritable(facts, '__scopedSnapshot', null);
  __setHiddenWritable(facts, '__scopedClosureLevel', 0);

  facts.__scopedSnapshot = snap;
  facts.__scopedClosureLevel = Number.MAX_SAFE_INTEGER;

  try {
    return fn();
  } finally {
    facts.__scopedSnapshot = oldSnap === undefined ? null : oldSnap;
    facts.__scopedClosureLevel = oldLvl === undefined ? 0 : oldLvl;
  }
}

function collectLogQueryConclusions(logQueryRules, facts, backRules, opts = {}) {
  const queryTriples = [];
  const queryDerived = [];
  const seen = new Set();

  if (!Array.isArray(logQueryRules) || logQueryRules.length === 0) {
    return { queryTriples, queryDerived };
  }

  ensureFactIndexes(facts);
  ensureBackRuleIndexes(backRules);

  const goalTable = __makeGoalTable();
  __attachGoalTable(facts, goalTable);
  __attachGoalTable(backRules, goalTable);

  const captureExplanations = !(opts && opts.captureExplanations === false);

  // Shared state across all query firings (mirrors forwardChain()).
  const varGen = [0];
  const skCounter = [0];
  const headSkolemCache = new Map();

  return __withScopedSnapshotForQueries(facts, () => {
    for (let qi = 0; qi < logQueryRules.length; qi++) {
      const r = logQueryRules[qi];
      if (!r || !Array.isArray(r.premise) || !Array.isArray(r.conclusion)) continue;

      const sols = proveGoals(r.premise, null, facts, backRules, 0, null, varGen, undefined, {
        deferBuiltins: true,
      });

      for (const s of sols) {
        const skMap = {};
        const instantiatedPremises = r.premise.map((b) => applySubstTriple(b, s));

        // Support dynamic heads (same semantics as forwardChain).
        let dynamicHeadTriples = null;
        let headBlankLabelsHere = r.headBlankLabels;
        if (r.__dynamicConclusionTerm) {
          const dynTerm = applySubstTerm(r.__dynamicConclusionTerm, s);
          const dynTriples = __graphTriplesOrTrue(dynTerm);
          dynamicHeadTriples = dynTriples !== null ? dynTriples : [];
          const dynHeadBlankLabels =
            dynamicHeadTriples && dynamicHeadTriples.length ? collectBlankLabelsInTriples(dynamicHeadTriples) : null;
          if (dynHeadBlankLabels && dynHeadBlankLabels.size) {
            headBlankLabelsHere = new Set([...headBlankLabelsHere, ...dynHeadBlankLabels]);
          }
        }

        const headPatterns =
          dynamicHeadTriples && dynamicHeadTriples.length ? r.conclusion.concat(dynamicHeadTriples) : r.conclusion;

        // Key head-blank skolemization on the head's own instantiated content
        // (see forwardChain's __emitForwardRuleSolution for why: two firings can
        // differ only in premise-only bindings yet produce an identical head).
        const instantiatedHeadTriples =
          headBlankLabelsHere && headBlankLabelsHere.size
            ? headPatterns.map((cpat) => applySubstTriple(cpat, s))
            : null;
        const fireKey = instantiatedHeadTriples ? __firingKey(1000000 + qi, instantiatedHeadTriples) : null;

        for (let __hi = 0; __hi < headPatterns.length; __hi++) {
          const cpat = headPatterns[__hi];
          const instantiated = instantiatedHeadTriples ? instantiatedHeadTriples[__hi] : applySubstTriple(cpat, s);
          const inst = skolemizeTripleForHeadBlanks(
            instantiated,
            headBlankLabelsHere,
            skMap,
            skCounter,
            fireKey,
            headSkolemCache,
          );
          if (!isGroundTriple(inst)) continue;
          const k = __tripleKeyForOutput(inst);
          if (seen.has(k)) continue;
          seen.add(k);
          queryTriples.push(inst);
          queryDerived.push(makeDerivedRecord(inst, r, instantiatedPremises, s, captureExplanations));
        }
      }
    }

    return { queryTriples, queryDerived };
  });
}

function forwardChainAndCollectLogQueryConclusions(
  facts,
  forwardRules,
  backRules,
  logQueryRules,
  onDerived,
  opts = {},
) {
  enterReasoningRun();
  try {
    // Forward chain first (saturates `facts`).
    const derived = forwardChain(facts, forwardRules, backRules, onDerived, opts);
    // Then collect query conclusions against the saturated closure.
    const { queryTriples, queryDerived } = collectLogQueryConclusions(logQueryRules, facts, backRules, opts);
    return { derived, queryTriples, queryDerived };
  } finally {
    exitReasoningRun();
  }
}

// (proof printing + log:outputString moved to lib/explain.js)

function isUnsupportedRdfJsConversionError(err) {
  return (
    err instanceof TypeError &&
    typeof err.message === 'string' &&
    err.message.startsWith('Cannot convert N3-only term ')
  );
}

function maybeTripleToRdfJsQuads(triple, rdfFactory, skipUnsupportedRdfJs) {
  try {
    return internalTripleToRdfJsQuads(triple, rdfFactory);
  } catch (err) {
    if (skipUnsupportedRdfJs && isUnsupportedRdfJsConversionError(err)) return [];
    throw err;
  }
}

function addRdfJsPayloadQuads(payload, quads) {
  if (!Array.isArray(quads) || quads.length === 0) return payload;
  payload.quads = quads;
  if (quads.length === 1) payload.quad = quads[0];
  return payload;
}

// Prefix the rendered closure with the declarations it uses, the same header
// the CLI prints, so closureN3 parses as a standalone document.
function __withPrefixHeader(bodyText, triples, prefixes, rdfMode) {
  if (!bodyText) return bodyText;
  let usedPrefixes = prefixes.prefixesUsedForOutput(triples);
  if (rdfMode) usedPrefixes = usedPrefixes.filter(([pfx]) => pfx === '' || bodyText.includes(pfx + ':'));

  const header = [];
  if (rdfMode && bodyText.includes('<<(')) header.push('VERSION "1.2"', '');
  for (const [pfx, base] of usedPrefixes) header.push(`@prefix ${pfx}: <${base}> .`);
  if (usedPrefixes.length) header.push('');
  return header.join('\n') + (header.length ? '\n' : '') + bodyText;
}

function reasonStream(input, opts = {}) {
  const {
    baseIri = null,
    proof = false,
    onDerived = null,
    includeInputFactsInClosure = true,
    enforceHttps = false,
    rdfjs = false,
    dataFactory = null,
    skipUnsupportedRdfJs = false,
    builtinModules = null,
    rdf = false,
    sourceLabel = '<input>',
  } = opts;

  const useRdfCompatibility = !!rdf;

  const parsedSourceList = parseN3SourceList(input, { baseIri, rdf: useRdfCompatibility, sourceLocations: proof });
  const parsedTextInput = (!parsedSourceList && proof && typeof input === 'string')
    ? parseN3Text(input, {
        baseIri: baseIri || '',
        label: sourceLabel || '<input>',
        keepSourceArtifacts: false,
        sourceLocations: true,
        rdf: useRdfCompatibility,
      })
    : null;
  const hasInlineN3 = input && typeof input === 'object' && !Array.isArray(input) && typeof input.n3 === 'string';
  const parsedInput = parsedSourceList || parsedTextInput || (hasInlineN3 ? null : normalizeParsedReasonerInputSync(input));
  const rdfFactory = rdfjs ? getDataFactory(dataFactory) : null;

  const __oldEnforceHttps = deref.getEnforceHttpsEnabled();
  deref.setEnforceHttpsEnabled(!!enforceHttps);
  proofCommentsEnabled = !!proof;

  function registerBuiltinModuleOption(mod, index) {
    if (!mod) return;
    if (typeof mod === 'string') {
      loadBuiltinModule(mod);
      return;
    }
    registerBuiltinModule(mod, `<reasonStream builtinModules[${index}]>`);
  }

  if (Array.isArray(builtinModules)) {
    for (let i = 0; i < builtinModules.length; i += 1) {
      registerBuiltinModuleOption(builtinModules[i], i);
    }
  } else {
    registerBuiltinModuleOption(builtinModules, 0);
  }

  let prefixes, triples, frules, brules, logQueryRules;

  if (parsedInput) {
    prefixes = parsedInput.prefixes;
    triples = parsedInput.triples;
    frules = parsedInput.frules;
    brules = parsedInput.brules;
    logQueryRules = parsedInput.logQueryRules;
    if (baseIri) prefixes.setBase(baseIri);
  } else {
    const n3Text = normalizeReasonerInputSync(input);
    const directDoc = parseN3Text(n3Text, {
      baseIri: baseIri || '',
      label: sourceLabel || '<input>',
      keepSourceArtifacts: false,
      sourceLocations: proof,
      rdf: useRdfCompatibility,
    });
    prefixes = directDoc.prefixes;
    triples = directDoc.triples;
    frules = directDoc.frules;
    brules = directDoc.brules;
    logQueryRules = directDoc.logQueryRules;
  }
  // Make the parsed prefixes available to log:trace output
  trace.setTracePrefixes(prefixes);

  // Materialize anonymous rdf:first/rdf:rest collections into list terms.
  // Named list nodes keep identity; list:* builtins can traverse them.
  materializeRdfLists(triples, frules.concat(logQueryRules || []), brules);

  // facts becomes the saturated closure because pushFactIndexed(...) appends into it
  // Keep non-ground top-level facts (e.g., universally-quantified N3 variables)
  // so they can participate in rule matching. Derived/output facts remain ground-gated elsewhere.
  const facts = triples.slice();

  let derived = [];
  let queryTriples = [];
  let queryDerived = [];

  if (Array.isArray(logQueryRules) && logQueryRules.length) {
    // Query-selection mode: derive full closure, then output only the unique
    // instantiated conclusion triples of the log:query directives.
    const res = forwardChainAndCollectLogQueryConclusions(facts, frules, brules, logQueryRules, null, { captureExplanations: proof, prefixes });
    derived = res.derived;
    queryTriples = res.queryTriples;
    queryDerived = res.queryDerived;

    // For compatibility with the streaming callback signature, we emit the
    // query-selected triples (not all derived facts).
    if (typeof onDerived === 'function') {
      for (const qdf of queryDerived) {
        const payload = { triple: useRdfCompatibility ? tripleToRdfCompatible(qdf.fact, prefixes) : tripleToN3(qdf.fact, prefixes), df: qdf };
        if (rdfFactory) {
          addRdfJsPayloadQuads(payload, maybeTripleToRdfJsQuads(qdf.fact, rdfFactory, skipUnsupportedRdfJs));
        }
        onDerived(payload);
      }
    }
  } else {
    // Default mode: output only newly derived forward facts.
    derived = forwardChain(
      facts,
      frules,
      brules,
      (df) => {
        if (typeof onDerived === 'function') {
          const payload = {
            triple: useRdfCompatibility ? tripleToRdfCompatible(df.fact, prefixes) : tripleToN3(df.fact, prefixes),
            df,
          };
          if (rdfFactory) {
            addRdfJsPayloadQuads(payload, maybeTripleToRdfJsQuads(df.fact, rdfFactory, skipUnsupportedRdfJs));
          }
          onDerived(payload);
        }
      },
      { captureExplanations: proof, prefixes },
    );
  }

  const closureTriples =
    Array.isArray(logQueryRules) && logQueryRules.length
      ? queryTriples
      : includeInputFactsInClosure
        ? facts
        : derived.map((d) => d.fact);

  const closureN3 = proof
    ? renderProofDocument(
        Array.isArray(logQueryRules) && logQueryRules.length ? queryDerived : derived,
        derived.concat(queryDerived || []),
        triples,
        prefixes,
        brules,
        frules.concat(logQueryRules || []),
      ).replace(/\n$/g, '')
    : __withPrefixHeader(
        useRdfCompatibility
          ? closureTriples.map((t) => tripleToRdfCompatible(t, prefixes)).join('\n')
          : Array.isArray(logQueryRules) && logQueryRules.length
            ? prettyPrintQueryTriples(closureTriples, prefixes)
            : closureTriples.map((t) => tripleToN3(t, prefixes)).join('\n'),
        closureTriples,
        prefixes,
        useRdfCompatibility,
      );

  const __out = {
    prefixes,
    facts, // saturated closure (Triple[])
    derived, // DerivedFact[]
    queryMode: Array.isArray(logQueryRules) && logQueryRules.length ? true : false,
    queryTriples,
    queryDerived,
    closureN3,
  };

  if (rdfFactory) {
    __out.closureQuads = closureTriples.flatMap((t) =>
      maybeTripleToRdfJsQuads(t, rdfFactory, skipUnsupportedRdfJs),
    );
    __out.queryQuads = queryTriples.flatMap((t) => maybeTripleToRdfJsQuads(t, rdfFactory, skipUnsupportedRdfJs));
  }
  deref.setEnforceHttpsEnabled(__oldEnforceHttps);
  return __out;
}


async function __parseRunAsyncInput(input, opts) {
  const {
    baseIri = null,
    proof = false,
    rdf = false,
    sourceLabel = '<input>',
  } = opts || {};

  const parsedSourceList = parseN3SourceList(input, { baseIri, rdf: !!rdf, sourceLocations: !!proof });
  if (parsedSourceList) return parsedSourceList;

  const parsedObject = await normalizeParsedReasonerInputAsync(input);
  if (parsedObject) {
    if (baseIri && parsedObject.prefixes && typeof parsedObject.prefixes.setBase === 'function') parsedObject.prefixes.setBase(baseIri);
    return parsedObject;
  }

  const n3Text = await normalizeReasonerInputAsync(input);
  return parseN3Text(n3Text, {
    baseIri: baseIri || '',
    label: sourceLabel || '<input>',
    keepSourceArtifacts: false,
    sourceLocations: !!proof,
    rdf: !!rdf,
  });
}

function __storePatternTerm(t, subst) {
  const applied = applySubstTerm(t, subst || __emptySubst());
  return containsVarTerm(applied) ? null : applied;
}

function __mergeStoreSubst(base, delta) {
  let out = base;
  for (const k of Object.keys(delta || {})) {
    const v = delta[k];
    if (Object.prototype.hasOwnProperty.call(out, k)) {
      if (!termsEqual(out[k], v)) return null;
    } else {
      if (out === base) out = __cloneSubst(base);
      out[k] = v;
    }
  }
  return out;
}

async function __proveGoalsAgainstStore(goals, subst, store, backRules, localFacts, depth, varGen, opts = {}) {
  if (!Array.isArray(goals) || goals.length === 0) return [subst || __emptySubst()];
  if (depth > 64) return [];

  const goal0 = applySubstTriple(goals[0], subst || __emptySubst());
  const rest = goals.slice(1);
  const out = [];

  if (isBuiltinPred(goal0.p)) {
    const deltas = evalBuiltin(goal0, __emptySubst(), localFacts || [], backRules || [], depth, varGen, undefined);
    for (const delta of deltas) {
      const nextSubst = __mergeStoreSubst(subst || __emptySubst(), delta);
      if (nextSubst === null) continue;
      out.push(...await __proveGoalsAgainstStore(rest, nextSubst, store, backRules, localFacts, depth + 1, varGen, opts));
      if (opts.maxResults && out.length >= opts.maxResults) return out.slice(0, opts.maxResults);
    }
    return out;
  }

  // Backward rules are kept in memory; they may call back into the persistent
  // fact store for their own premises.
  if (goal0.p instanceof Iri && Array.isArray(backRules) && backRules.length) {
    ensureBackRuleIndexes(backRules);
    const candRules = (backRules.__byHeadPred.get(goal0.p.__tid) || []).concat(backRules.__wildHeadPred || []);
    for (const r of candRules) {
      if (!r || !Array.isArray(r.conclusion) || r.conclusion.length !== 1) continue;
      const rStd = standardizeRule(r, varGen);
      const head = rStd.conclusion[0];
      const s2 = unifyTriple(head, goal0, subst || __emptySubst());
      if (s2 === null) continue;
      const newGoals = (rStd.premise || []).concat(rest);
      out.push(...await __proveGoalsAgainstStore(newGoals, s2, store, backRules, localFacts, depth + 1, varGen, opts));
      if (opts.maxResults && out.length >= opts.maxResults) return out.slice(0, opts.maxResults);
    }
  }

  const sPat = __storePatternTerm(goal0.s, subst || __emptySubst());
  const pPat = __storePatternTerm(goal0.p, subst || __emptySubst());
  const oPat = __storePatternTerm(goal0.o, subst || __emptySubst());

  for await (const fact of store.match(sPat, pPat, oPat)) {
    const s2 = unifyTriple(goal0, fact, subst || __emptySubst());
    if (s2 === null) continue;
    out.push(...await __proveGoalsAgainstStore(rest, s2, store, backRules, localFacts, depth + 1, varGen, opts));
    if (opts.maxResults && out.length >= opts.maxResults) return out.slice(0, opts.maxResults);
  }

  return out;
}

async function runStoreBacked(input, store, opts = {}) {
  const parsed = parseN3SourceList(input, {
    baseIri: opts.baseIri || null,
    rdf: !!opts.rdf,
    sourceLocations: !!opts.proof,
  }) || input;

  const prefixes = parsed.prefixes;
  const triples = parsed.triples || [];
  const frules = parsed.frules || [];
  const brules = parsed.brules || [];
  const qrules = parsed.logQueryRules || [];

  materializeRdfLists(triples, frules.concat(qrules || []), brules);
  await store.batchAdd(triples, 'explicit');

  const derived = [];
  const derivedKeys = new Set();
  const varGen = [0];
  const maxIterations = Number.isInteger(opts.maxIterations) && opts.maxIterations > 0 ? opts.maxIterations : 1024;

  for (let iteration = 0; iteration < maxIterations; iteration += 1) {
    let changed = false;
    for (let ruleIndex = 0; ruleIndex < frules.length; ruleIndex += 1) {
      const r = frules[ruleIndex];
      if (!r || r.isFuse || r.__dynamicConclusionTerm) continue;
      __prepareForwardRule(r);
      const solutions = await __proveGoalsAgainstStore(r.premise || [], __emptySubst(), store, brules, triples, 0, varGen, {});
      for (const subst of solutions) {
        for (const cpat of r.conclusion || []) {
          const fact = applySubstTriple(cpat, subst);
          if (!isGroundTriple(fact)) continue;
          if (await store.add(fact, 'inferred')) {
            const df = makeDerivedRecord(fact, r, () => (r.premise || []).map((p) => applySubstTriple(p, subst)), subst, false);
            const key = tripleToStoreKey(fact);
            if (!derivedKeys.has(key)) {
              derivedKeys.add(key);
              derived.push(df);
            }
            changed = true;
          }
        }
      }
    }
    if (!changed) break;
  }

  let queryTriples = [];
  let queryDerived = [];
  if (qrules.length) {
    for (const r of qrules) {
      const solutions = await __proveGoalsAgainstStore(r.premise || [], __emptySubst(), store, brules, triples, 0, varGen, {});
      for (const subst of solutions) {
        for (const cpat of r.conclusion || []) {
          const fact = applySubstTriple(cpat, subst);
          if (!isGroundTriple(fact)) continue;
          queryTriples.push(fact);
          queryDerived.push(makeDerivedRecord(fact, r, () => (r.premise || []).map((p) => applySubstTriple(p, subst)), subst, false));
        }
      }
    }
  }

  if (queryTriples.length) {
    const seen = new Set();
    queryTriples = queryTriples.filter((tr) => {
      const key = tripleToStoreKey(tr);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  return {
    prefixes,
    facts: [],
    derived,
    queryMode: !!qrules.length,
    queryTriples,
    queryDerived,
    closureN3: __withPrefixHeader(
      qrules.length
        ? prettyPrintQueryTriples(queryTriples, prefixes)
        : derived.map((df) => (opts.rdf ? tripleToRdfCompatible(df.fact, prefixes) : tripleToN3(df.fact, prefixes))).join('\n'),
      qrules.length ? queryTriples : derived.map((df) => df.fact),
      prefixes,
      !!opts.rdf,
    ),
    store,
    storeBacked: true,
  };
}


function __withoutStoreOptions(opts) {
  const out = { ...(opts || {}) };
  delete out.store;
  delete out.storePath;
  delete out.storeClear;
  return out;
}

function __normalizeStoreOption(opts) {
  const cfg = opts && opts.store;
  if (!cfg) return null;
  if (typeof cfg === 'string') return { name: cfg, path: opts.storePath || undefined, clear: !!opts.storeClear };
  if (typeof cfg === 'object') {
    return {
      ...cfg,
      path: cfg.path || opts.storePath || undefined,
      clear: !!(cfg.clear || opts.storeClear),
    };
  }
  throw new TypeError('runAsync option "store" must be a store name string or a store options object');
}

async function runAsync(input, opts = {}) {
  const storeConfig = __normalizeStoreOption(opts);
  const runOpts = __withoutStoreOptions(opts);

  // No store configured: keep ordinary in-memory behavior, but accept async RDF/JS
  // iterables by normalizing the input before calling the synchronous engine.
  if (!storeConfig) {
    const normalizedInput = parseN3SourceList(input, {
      baseIri: runOpts.baseIri || null,
      rdf: !!runOpts.rdf,
      sourceLocations: !!runOpts.proof,
    }) || (await normalizeReasonerInputAsync(input));
    return reasonStream(normalizedInput, runOpts);
  }

  const store = await createFactStore(storeConfig);
  let closeStore = true;
  try {
    const parsed = await __parseRunAsyncInput(input, runOpts);

    // Persist the newly supplied explicit facts first, then include all stored
    // facts as the starting closure for this run.  This lets --store reuse facts
    // across runs while keeping the current in-memory prover semantics intact.
    await store.batchAdd(parsed.triples || [], 'explicit');
    const storedTriples = await collectStore(store);

    const storedKeys = new Set();
    for (const tr of storedTriples) storedKeys.add(require('./store').tripleToStoreKey(tr));
    const mergedTriples = storedTriples.slice();
    for (const tr of parsed.triples || []) {
      const key = require('./store').tripleToStoreKey(tr);
      if (!storedKeys.has(key)) {
        storedKeys.add(key);
        mergedTriples.push(tr);
      }
    }

    const result = reasonStream(
      {
        prefixes: parsed.prefixes,
        triples: mergedTriples,
        frules: parsed.frules,
        brules: parsed.brules,
        logQueryRules: parsed.logQueryRules,
      },
      runOpts,
    );

    await store.batchAdd((result.derived || []).map((df) => df.fact), 'inferred');
    result.store = store;
    closeStore = false;
    return result;
  } catch (e) {
    await store.close();
    throw e;
  } finally {
    // Keep result.store usable for callers.  On exceptional paths it is closed
    // above; on success callers may close it when they are done.
    if (closeStore) {
      try { await store.close(); } catch {}
    }
  }
}

function reasonRdfJs(input, opts = {}) {
  const { dataFactory = null, skipUnsupportedRdfJs = false, ...restOpts } = opts || {};
  const rdfFactory = getDataFactory(dataFactory);

  const queue = [];
  const waiters = [];
  let done = false;
  let failure = null;

  const flush = () => {
    while (waiters.length && (queue.length || done)) {
      const resolve = waiters.shift();
      if (queue.length) resolve({ value: queue.shift(), done: false });
      else if (failure) resolve(Promise.reject(failure));
      else resolve({ value: undefined, done: true });
    }
  };

  Promise.resolve().then(async () => {
    try {
      const normalizedInput = parseN3SourceList(input, { ...restOpts, sourceLocations: !!(restOpts.proof || restOpts.proofComments) }) || (await normalizeReasonerInputAsync(input));
      reasonStream(normalizedInput, {
        ...restOpts,
        rdfjs: false,
        onDerived: ({ df }) => {
          const quads = maybeTripleToRdfJsQuads(df.fact, rdfFactory, skipUnsupportedRdfJs);
          if (quads.length) {
            queue.push(...quads);
            flush();
          }
        },
      });
    } catch (e) {
      failure = e;
    } finally {
      done = true;
      flush();
    }
  });

  return {
    [Symbol.asyncIterator]() {
      return this;
    },
    next() {
      if (queue.length) return Promise.resolve({ value: queue.shift(), done: false });
      if (failure) return Promise.reject(failure);
      if (done) return Promise.resolve({ value: undefined, done: true });
      return new Promise((resolve) => waiters.push(resolve));
    },
  };
}

// Minimal export surface for Node + browser/worker
function main() {
  __exitProcessOnFatal = true;
  // Lazily require to avoid hard cycles in the module graph.
  const result = require('./cli').main();
  if (result && typeof result.then === 'function') {
    result.catch((e) => {
      const msg = e && e.stack ? e.stack : e && e.message ? e.message : String(e);
      console.error(msg);
      process.exit(1);
    });
  }
  return result;
}

// ---------------------------------------------------------------------------
// Internals (exposed for playground.html)
// ---------------------------------------------------------------------------
// The original monolithic eyeling.js exposed many internal functions and flags
// as globals. playground.html (web worker) still relies on a subset of these.

function getEnforceHttpsEnabled() {
  return deref.getEnforceHttpsEnabled();
}

function setEnforceHttpsEnabled(v) {
  deref.setEnforceHttpsEnabled(!!v);
}

function getProofCommentsEnabled() {
  return proofCommentsEnabled;
}

function setProofCommentsEnabled(v) {
  proofCommentsEnabled = !!v;
}

function getSuperRestrictedMode() {
  return superRestrictedMode;
}

function getMaxSearchFrames() {
  return maxSearchFrames;
}

// 0, or anything not a positive finite number, removes the limit.
function setMaxSearchFrames(v) {
  const n = typeof v === 'number' ? v : Number(v);
  maxSearchFrames = Number.isFinite(n) && n > 0 ? Math.floor(n) : Infinity;
}

function setSuperRestrictedMode(v) {
  superRestrictedMode = !!v;
}

function getTracePrefixes() {
  return trace.getTracePrefixes();
}

function setTracePrefixes(v) {
  trace.setTracePrefixes(v);
}

module.exports = {
  reasonStream,
  runAsync,
  runStoreBacked,
  reasonRdfJs,
  collectLogQueryConclusions,
  forwardChainAndCollectLogQueryConclusions,
  collectOutputStringsFromFacts,
  renderProofDocument,
  main,
  version,
  N3SyntaxError,
  Parser,
  lex,
  // playground internals
  forwardChain,
  materializeRdfLists,
  isGroundTriple,
  printExplanation,
  // used by playground worker to stringify derived triples with prefixes
  tripleToN3,
  tripleToRdfCompatible,
  // pretty log:query output (when proof comments are disabled)
  prettyPrintQueryTriples,
  getEnforceHttpsEnabled,
  setEnforceHttpsEnabled,
  getProofCommentsEnabled,
  setProofCommentsEnabled,
  getSuperRestrictedMode,
  setSuperRestrictedMode,
  getTracePrefixes,
  setTracePrefixes,
  getDeterministicSkolemEnabled,
  setDeterministicSkolemEnabled,
  registerBuiltin,
  unregisterBuiltin,
  registerBuiltinModule,
  loadBuiltinModule,
  listBuiltinIris,
  INFERENCE_FUSE_EXIT_CODE,
  SEARCH_LIMIT_EXIT_CODE,
  DEFAULT_MAX_SEARCH_FRAMES,
  getMaxSearchFrames,
  setMaxSearchFrames,
  createFactStore,
  MemoryFactStore,
  PersistentFactStore,
};

  };
  __modules["lib/entry.js"] = function(require, module, exports){
/**
 * Eyeling Reasoner — entry
 *
 * Package entry module used by the bundler and runtime entrypoints.
 * Keeps exports wiring separate from the core engine implementation.
 */

'use strict';

// Entry point for the bundled eyeling.js.
// We intentionally re-export a small set of internals so playground.html (worker)
// can call into the reasoner like the original monolithic build did.

const engine = require('./engine');
const { dataFactory } = require('./rdfjs');
const { parseN3Text } = require('./multisource');
const { checkProofDocument, readProofDocument, verdict: proofVerdict } = require('./check-proof');

module.exports = {
  // public
  reasonStream: engine.reasonStream,
  runAsync: engine.runAsync,
  reasonRdfJs: engine.reasonRdfJs,
  parseN3Text,
  checkProofDocument,
  readProofDocument,
  proofVerdict,
  rdfjs: dataFactory,
  main: engine.main,
  version: engine.version,
  INFERENCE_FUSE_EXIT_CODE: engine.INFERENCE_FUSE_EXIT_CODE,

  // internals for playground.html
  lex: engine.lex,
  Parser: engine.Parser,
  forwardChain: engine.forwardChain,
  collectLogQueryConclusions: engine.collectLogQueryConclusions,
  forwardChainAndCollectLogQueryConclusions: engine.forwardChainAndCollectLogQueryConclusions,
  materializeRdfLists: engine.materializeRdfLists,
  isGroundTriple: engine.isGroundTriple,
  printExplanation: engine.printExplanation,
  renderProofDocument: engine.renderProofDocument,
  tripleToN3: engine.tripleToN3,
  collectOutputStringsFromFacts: engine.collectOutputStringsFromFacts,
  prettyPrintQueryTriples: engine.prettyPrintQueryTriples,
  registerBuiltin: engine.registerBuiltin,
  unregisterBuiltin: engine.unregisterBuiltin,
  registerBuiltinModule: engine.registerBuiltinModule,
  loadBuiltinModule: engine.loadBuiltinModule,
  listBuiltinIris: engine.listBuiltinIris,
  createFactStore: engine.createFactStore,
  MemoryFactStore: engine.MemoryFactStore,
  PersistentFactStore: engine.PersistentFactStore,
  getEnforceHttpsEnabled: engine.getEnforceHttpsEnabled,
  setEnforceHttpsEnabled: engine.setEnforceHttpsEnabled,
  getProofCommentsEnabled: engine.getProofCommentsEnabled,
  setProofCommentsEnabled: engine.setProofCommentsEnabled,
  getTracePrefixes: engine.getTracePrefixes,
  setTracePrefixes: engine.setTracePrefixes,
};

  };
  __modules["lib/explain.js"] = function(require, module, exports){
/**
 * Eyeling Reasoner — explain/output
 *
 * Pretty-printing of proofs and log:outputString aggregation.
 * Extracted from engine.js to keep the core engine focused on inference/search.
 */
'use strict';

const { LOG_NS, Literal, Iri, Blank, Var, GraphTerm, varsInRule, literalParts, PrefixEnv } = require('./prelude');

const { termToN3, tripleToN3 } = require('./printing');
const { parseNumericLiteralInfo, termToJsString } = require('./builtins');

function makeExplain(deps) {
  const applySubstTerm = deps.applySubstTerm;
  const skolemKeyFromTerm = deps.skolemKeyFromTerm;
  const isBuiltinPred = typeof deps.isBuiltinPred === 'function' ? deps.isBuiltinPred : () => false;
  const findBackwardProofForGoal = typeof deps.findBackwardProofForGoal === 'function' ? deps.findBackwardProofForGoal : null;

  function printExplanation(df, prefixes) {
    console.log('# ----------------------------------------------------------------------');
    console.log('# Proof for derived triple:');

    // Fact line(s), indented 2 spaces after '# '
    for (const line of tripleToN3(df.fact, prefixes).split(/\r?\n/)) {
      const stripped = line.replace(/\s+$/, '');
      if (stripped) {
        console.log('#   ' + stripped);
      }
    }

    if (!df.premises.length) {
      console.log('# This triple is the head of a forward rule with an empty premise,');
      console.log('# so it holds unconditionally whenever the program is loaded.');
    } else {
      console.log('# It holds because the following instance of the rule body is provable:');

      // Premises, also indented 2 spaces after '# '
      for (const prem of df.premises) {
        for (const line of tripleToN3(prem, prefixes).split(/\r?\n/)) {
          const stripped = line.replace(/\s+$/, '');
          if (stripped) {
            console.log('#   ' + stripped);
          }
        }
      }

      console.log('# via the schematic forward rule:');

      // Rule pretty-printed
      console.log('#   {');
      for (const tr of df.rule.premise) {
        for (const line of tripleToN3(tr, prefixes).split(/\r?\n/)) {
          const stripped = line.replace(/\s+$/, '');
          if (stripped) {
            console.log('#     ' + stripped);
          }
        }
      }
      console.log('#   } => {');
      for (const tr of df.rule.conclusion) {
        for (const line of tripleToN3(tr, prefixes).split(/\r?\n/)) {
          const stripped = line.replace(/\s+$/, '');
          if (stripped) {
            console.log('#     ' + stripped);
          }
        }
      }
      console.log('#   } .');
    }

    // Substitution block
    const ruleVars = varsInRule(df.rule);
    const visibleNames = Object.keys(df.subst)
      .filter((name) => ruleVars.has(name))
      .sort();

    if (visibleNames.length) {
      console.log('# with substitution (on rule variables):');
      for (const v of visibleNames) {
        const fullTerm = applySubstTerm(new Var(v), df.subst);
        const rendered = termToN3(fullTerm, prefixes);
        const lines = rendered.split(/\r?\n/);

        if (lines.length === 1) {
          // single-line term
          const stripped = lines[0].replace(/\s+$/, '');
          if (stripped) {
            console.log('#   ?' + v + ' = ' + stripped);
          }
        } else {
          // multi-line term (e.g. a formula)
          const first = lines[0].trimEnd(); // usually "{"
          if (first) {
            console.log('#   ?' + v + ' = ' + first);
          }
          for (let i = 1; i < lines.length; i++) {
            const stripped = lines[i].trim();
            if (!stripped) continue;
            if (i === lines.length - 1) {
              // closing brace
              console.log('#   ' + stripped);
            } else {
              // inner triple lines
              console.log('#     ' + stripped);
            }
          }
        }
      }
    }

    console.log('# Therefore the derived triple above is entailed by the rules and facts.');
    console.log('# ----------------------------------------------------------------------\n');
  }


  const PE_NS = 'https://eyereasoner.github.io/pe#';

  function n3String(value) {
    return JSON.stringify(String(value));
  }

  function lineIndent(text, prefix) {
    return String(text)
      .split(/\r?\n/)
      .map((line) => (line.length ? prefix + line : line))
      .join('\n');
  }

  function graphForTriple(tr, prefixes) {
    const body = tripleToN3(tr, prefixes).trimEnd();
    if (!body.includes('\n')) return `{ ${body} }`;
    return `{
${lineIndent(body, '    ')}
}`;
  }

  function clonePrefixEnvWithProofVocabulary(prefixes) {
    const map = { ...(prefixes && prefixes.map ? prefixes.map : {}) };
    if (!map.pe) map.pe = PE_NS;
    return new PrefixEnv(map, (prefixes && prefixes.baseIri) || '');
  }

  function proofTripleKey(tr) {
    if (!tr) return '';
    return `${skolemKeyFromTerm(tr.s)}\t${skolemKeyFromTerm(tr.p)}\t${skolemKeyFromTerm(tr.o)}`;
  }

  function sourceLabelForProof(source) {
    if (!source || typeof source.label !== 'string' || !source.label) return '<unknown>';
    // Keep proof output stable when the CLI is invoked with paths such as examples/foo.n3.
    return source.label.replace(/\\/g, '/').split('/').pop() || source.label;
  }

  function sourceKeyForProof(source) {
    if (!source) return '<unknown>';
    return `${sourceLabelForProof(source)}:${Number.isInteger(source.line) ? source.line : ''}`;
  }

  // A proof step cites the rule it applied by that rule's number in the
  // document, read in source order. eyeron, eyeleng and eyeprolog cite a
  // rule the same way, so one step reads the same in all four.
  function ruleNumbering(rules) {
    const ordered = (rules || []).filter(Boolean).map((rule, index) => ({ rule, index }));
    ordered.sort((a, b) => {
      const ao = Number.isInteger(a.rule.__sourceOffset) ? a.rule.__sourceOffset : Infinity;
      const bo = Number.isInteger(b.rule.__sourceOffset) ? b.rule.__sourceOffset : Infinity;
      return ao - bo || a.index - b.index;
    });
    const byRule = new Map();
    const bySource = new Map();
    ordered.forEach(({ rule }, position) => {
      const number = position + 1;
      if (!byRule.has(rule)) byRule.set(rule, number);
      const key = sourceKeyForProof(rule.__source);
      if (key !== '<unknown>' && !bySource.has(key)) bySource.set(key, number);
    });
    return { byRule, bySource };
  }

  // Reasoning rewrites a rule's premises for backward chaining and rule
  // generation, so the rule a derivation carries is not always the object
  // the document holds; its source location still identifies it. A rule
  // the engine generated at run time has no number to cite.
  // How a step cites the rule it applied.
  //
  // A rule written in the document is cited by its number there, which a
  // reader can look up. A rule the engine *generated* while reasoning is in
  // no document, so a number into a list the reader cannot reproduce would
  // say nothing: the step carries that rule itself instead. The generated
  // rule is also a derived statement, so the proof contains a step deriving
  // it, and a checker can hold the citation to that.
  function ruleReference(rule, numbering, prefixes) {
    if (!rule || !numbering) return n3String('<unknown>');
    if (rule.__source) {
      const direct = numbering.byRule.get(rule);
      if (direct) return String(direct);
      const bySource = numbering.bySource.get(sourceKeyForProof(rule.__source));
      if (bySource) return String(bySource);
    }
    return termToN3(new GraphTerm([ruleStatement(rule)]), prefixes);
  }

  // The triple a rule *is*, in its own direction, which N3 can match like
  // any other statement: `{premises} log:implies {conclusion}`, or the
  // `log:impliedBy` form for a backward rule.
  function ruleStatement(rule) {
    const premise = new GraphTerm(rule.premise || []);
    const conclusion = new GraphTerm(rule.conclusion || []);
    return rule.isForward === false
      ? { s: conclusion, p: new Iri(`${LOG_NS}impliedBy`), o: premise }
      : { s: premise, p: new Iri(`${LOG_NS}implies`), o: conclusion };
  }

  function renderBindingItems(df, prefixes) {
    if (!df || !df.rule || !df.subst) return [];
    const ruleVars = varsInRule(df.rule);
    const visibleNames = Object.keys(df.subst)
      .filter((name) => ruleVars.has(name))
      .sort();
    if (!visibleNames.length) return [];
    const sourceNames = (df.rule && df.rule.__proofVarSourceNames) || null;
    return visibleNames.map((name) => {
      const value = applySubstTerm(new Var(name), df.subst);
      const displayName = sourceNames && sourceNames[name] ? sourceNames[name] : name;
      return `[ pe:var ${n3String(displayName)}; pe:value ${termToN3(value, prefixes)} ]`;
    });
  }

  function withLastLineSuffix(text, suffix) {
    const lines = String(text).split(/\r?\n/);
    lines[lines.length - 1] += suffix;
    return lines.join('\n');
  }

  function renderPredicateObjects(predicate, objects, isLast) {
    const values = (objects || []).filter((value) => value);
    if (!values.length) return [];
    const end = isLast ? '.' : ';';
    if (values.length === 1 && !values[0].includes('\n')) {
      return [`    ${predicate} ${values[0]}${end}`];
    }
    const out = [`    ${predicate}`];
    for (let i = 0; i < values.length; i++) {
      const suffix = i === values.length - 1 ? end : ',';
      out.push(lineIndent(withLastLineSuffix(values[i], suffix), '      '));
    }
    return out;
  }

  function proofEntryKey(entry) {
    if (!entry) return '';
    if (entry.kind === 'rule') {
      const df = entry.df;
      const source = df && df.rule && df.rule.__source;
      const premiseKey = (df && df.premises ? df.premises : []).map(proofTripleKey).join('|');
      return `rule:${proofTripleKey(df && df.fact)}:${sourceKeyForProof(source)}:${premiseKey}`;
    }
    if (entry.kind === 'builtin') return `builtin:${proofTripleKey(entry.fact)}`;
    return `fact:${proofTripleKey(entry.fact)}:${sourceKeyForProof(entry.source)}`;
  }

  // One walk across every claim, not one per claim: a premise shared by
  // several derivations is explained once, so a proof stays linear in the
  // size of the derivation it explains rather than growing with its square.
  function collectAllProofEntries(roots, derivedByKey, baseFactByKey, resolveBackwardProof) {
    const entries = [];
    const seen = new Set();

    function remember(entry) {
      const key = proofEntryKey(entry);
      if (!key || seen.has(key)) return false;
      seen.add(key);
      entries.push(entry);
      return true;
    }

    function derivedCandidatesForKey(key) {
      const found = derivedByKey.get(key);
      if (!found) return [];
      return Array.isArray(found) ? found : [found];
    }

    function visitProofNode(proof, fallbackTriple, parentDf) {
      if (!proof) {
        visitFactTriple(fallbackTriple, parentDf);
        return;
      }
      if (proof.kind === 'rule' && proof.df) {
        visitDerivedFact(proof.df, proof.children || null);
        return;
      }
      if (proof.kind === 'builtin') {
        remember({ kind: 'builtin', fact: proof.fact || fallbackTriple, builtin: proof.builtin || (proof.fact && proof.fact.p) });
        return;
      }
      remember({ kind: 'fact', fact: proof.fact || fallbackTriple, source: proof.source });
    }

    function visitFactTriple(tr, parentDf) {
      const key = proofTripleKey(tr);
      const base = baseFactByKey.get(key) || null;
      if (base) {
        remember({ kind: 'fact', fact: base, source: base.__source });
        return;
      }

      const candidates = derivedCandidatesForKey(key);
      const df = candidates.find((candidate) => candidate !== parentDf) || null;
      if (df) {
        visitDerivedFact(df);
        return;
      }

      if (tr && isBuiltinPred(tr.p)) {
        remember({ kind: 'builtin', fact: tr, builtin: tr.p });
        return;
      }

      if (resolveBackwardProof) {
        const proof = resolveBackwardProof(tr);
        if (proof) {
          visitProofNode(proof, tr, parentDf);
          return;
        }
      }

      remember({ kind: 'fact', fact: tr, source: null });
    }

    function visitDerivedFact(df, children) {
      if (!df || !df.fact) return;
      const entry = { kind: 'rule', df };
      if (!remember(entry)) return;

      if (Array.isArray(children) && children.length) {
        for (const child of children) visitProofNode(child, null, df);
        return;
      }
      for (const prem of df.premises || []) visitFactTriple(prem, df);
    }

    for (const root of roots || []) visitDerivedFact(root);
    return entries;
  }

  function collectProofOutputTriples(outputDerived) {
    const out = [];
    const seen = new Set();
    for (const df of outputDerived || []) {
      if (!df || !df.fact) continue;
      const key = proofTripleKey(df.fact);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(df.fact);
    }
    return out;
  }

  function renderProofEntry(entry, prefixes, numbering) {
    if (!entry) return '';
    if (entry.kind === 'fact') {
      return `  ${graphForTriple(entry.fact, prefixes)}\n    pe:fact ${n3String(sourceLabelForProof(entry.source))}.`;
    }
    if (entry.kind === 'builtin') {
      return `  ${graphForTriple(entry.fact, prefixes)}\n    pe:builtin ${termToN3(entry.builtin, prefixes)}.`;
    }

    const df = entry.df;
    const bindingItems = renderBindingItems(df, prefixes);
    const useItems = (df.premises || []).map((prem) => graphForTriple(prem, prefixes));
    const propertyGroups = [
      { predicate: 'pe:rule', objects: [ruleReference(df.rule, numbering, prefixes)] },
      { predicate: 'pe:binding', objects: bindingItems },
      { predicate: 'pe:uses', objects: useItems },
    ].filter((group) => group.objects.length);

    let out = `  ${graphForTriple(df.fact, prefixes)}\n`;
    for (let i = 0; i < propertyGroups.length; i++) {
      const group = propertyGroups[i];
      out += renderPredicateObjects(group.predicate, group.objects, i === propertyGroups.length - 1).join('\n') + '\n';
    }
    return out.trimEnd();
  }

  // A step is built for the two-space indent it needs inside a `DATA { ... }`
  // block, which is how the SPARQL-RL rendering uses these same helpers. An
  // N3 step stands at the margin, so the indent comes back off here.
  function outdent(block) {
    return String(block).split(/\r?\n/).map((line) => (line.startsWith('  ') ? line.slice(2) : line)).join('\n');
  }

  function renderProofDocument(outputDerived, allDerived, baseFacts, prefixes, backRules, documentRules) {
    const selectedDerived = Array.isArray(outputDerived) ? outputDerived.filter((df) => df && df.fact) : [];
    if (!selectedDerived.length) return '';

    const proofPrefixes = clonePrefixEnvWithProofVocabulary(prefixes);
    const derivedByKey = new Map();
    function addDerived(df) {
      if (!df || !df.fact) return;
      const key = proofTripleKey(df.fact);
      let bucket = derivedByKey.get(key);
      if (!bucket) {
        bucket = [];
        derivedByKey.set(key, bucket);
      }
      if (!bucket.includes(df)) bucket.push(df);
    }
    for (const df of allDerived || []) addDerived(df);
    for (const df of selectedDerived) addDerived(df);

    const baseFactByKey = new Map();
    for (const tr of baseFacts || []) {
      if (!tr) continue;
      const key = proofTripleKey(tr);
      if (!baseFactByKey.has(key)) baseFactByKey.set(key, tr);
    }

    const resolveBackwardProof = findBackwardProofForGoal
      ? (tr) => findBackwardProofForGoal(tr, baseFacts || [], backRules || [], { maxDepth: 64 })
      : null;

    const numbering = ruleNumbering((documentRules || []).concat(backRules || []));

    const outputTriples = collectProofOutputTriples(selectedDerived);
    const entries = collectAllProofEntries(selectedDerived, derivedByKey, baseFactByKey, resolveBackwardProof);
    const proofRelationTriples = [];
    for (const entry of entries) {
      const fact = entry.kind === 'rule' ? entry.df.fact : entry.fact;
      // These stand-in triples only decide which prefixes the document
      // declares; the rendered step carries the real justification.
      const justification = entry.kind === 'builtin' && entry.builtin ? entry.builtin : new Iri(PE_NS + 'source');
      proofRelationTriples.push({ s: new GraphTerm([fact]), p: new Iri(PE_NS + entry.kind), o: justification });
      if (entry.kind === 'rule') {
        for (const prem of entry.df.premises || []) proofRelationTriples.push({ s: new GraphTerm([fact]), p: new Iri(PE_NS + 'uses'), o: new GraphTerm([prem]) });
      }
    }

    const usedPrefixes = proofPrefixes.prefixesUsedForOutput(outputTriples.concat(proofRelationTriples));
    if (!usedPrefixes.some(([pfx]) => pfx === 'pe')) usedPrefixes.push(['pe', PE_NS]);
    usedPrefixes.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

    const parts = [];
    for (const [pfx, base] of usedPrefixes) {
      if (!base) continue;
      if (pfx === '') parts.push(`@prefix : <${base}> .`);
      else parts.push(`@prefix ${pfx}: <${base}> .`);
    }
    if (parts.length) parts.push('');

    parts.push(...outputTriples.map((tr) => tripleToN3(tr, proofPrefixes)));
    // Each step is an ordinary top-level triple whose subject is its own
    // quoted conclusion, so a proof document reads -- and re-reads, when fed
    // back to the reasoner -- as plain facts about the claims it explains.
    for (const entry of entries) {
      parts.push('');
      parts.push(outdent(renderProofEntry(entry, proofPrefixes, numbering)));
    }

    return parts.join('\n').replace(/[ \t]+$/gm, '').replace(/\s*$/g, '') + '\n';
  }

  // ===========================================================================
  // CLI entry point
  // ===========================================================================
  // ===========================================================================
  // log:outputString support
  // ===========================================================================

  function compareOutputStringKeys(a, b) {
    // Deterministic ordering of keys. The spec only requires "order of the subject keys"
    // and leaves concrete term ordering reasoner-dependent. We implement:
    //   1) numeric literals (numeric value)
    //   2) plain literals (lexical form)
    //   3) IRIs
    //   4) blank nodes (label)
    //   5) fallback: skolemKeyFromTerm
    const aNum = parseNumericLiteralInfo(a);
    const bNum = parseNumericLiteralInfo(b);
    if (aNum && bNum) {
      // bigint or number
      if (aNum.kind === 'bigint' && bNum.kind === 'bigint') {
        if (aNum.value < bNum.value) return -1;
        if (aNum.value > bNum.value) return 1;
        return 0;
      }
      const av = Number(aNum.value);
      const bv = Number(bNum.value);
      if (av < bv) return -1;
      if (av > bv) return 1;
      return 0;
    }
    if (aNum && !bNum) return -1;
    if (!aNum && bNum) return 1;

    // Plain literal ordering (lexical)
    if (a instanceof Literal && b instanceof Literal) {
      const [alex] = literalParts(a.value);
      const [blex] = literalParts(b.value);
      if (alex < blex) return -1;
      if (alex > blex) return 1;
      return 0;
    }
    if (a instanceof Literal && !(b instanceof Literal)) return -1;
    if (!(a instanceof Literal) && b instanceof Literal) return 1;

    // IRIs
    if (a instanceof Iri && b instanceof Iri) {
      if (a.value < b.value) return -1;
      if (a.value > b.value) return 1;
      return 0;
    }
    if (a instanceof Iri && !(b instanceof Iri)) return -1;
    if (!(a instanceof Iri) && b instanceof Iri) return 1;

    // Blank nodes
    if (a instanceof Blank && b instanceof Blank) {
      if (a.label < b.label) return -1;
      if (a.label > b.label) return 1;
      return 0;
    }
    if (a instanceof Blank && !(b instanceof Blank)) return -1;
    if (!(a instanceof Blank) && b instanceof Blank) return 1;

    // Fallback
    const ak = skolemKeyFromTerm(a);
    const bk = skolemKeyFromTerm(b);
    if (ak < bk) return -1;
    if (ak > bk) return 1;
    return 0;
  }

  function addMarkdownHardBreaks(text) {
    const normalized = String(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    if (!normalized.startsWith('# ')) return text;

    return normalized
      .split('\n')
      .map((line) => {
        if (line.length === 0) return line;
        return line.replace(/[ \t]+$/g, '') + '  ';
      })
      .join('\n');
  }

  function collectOutputStringsFromFacts(facts, prefixes) {
    // Gather all (key, string) pairs from the saturated fact store.
    const pairs = [];
    for (const tr of facts) {
      if (!(tr && tr.p instanceof Iri)) continue;
      if (tr.p.value !== LOG_NS + 'outputString') continue;
      if (!(tr.o instanceof Literal)) continue;

      const s = termToJsString(tr.o);
      if (s === null) continue;

      pairs.push({ key: tr.s, text: s, idx: pairs.length });
    }

    pairs.sort((a, b) => {
      const c = compareOutputStringKeys(a.key, b.key, prefixes);
      if (c !== 0) return c;
      return a.idx - b.idx; // stable tie-breaker
    });

    return addMarkdownHardBreaks(pairs.map((p) => p.text).join(''));
  }

  return { printExplanation, renderProofDocument, collectOutputStringsFromFacts };
}

module.exports = { makeExplain };

  };
  __modules["lib/fast_rdf.js"] = function(require, module, exports){
/**
 * Fast RDF compatibility parser for line-oriented RDF inputs.
 *
 * This is deliberately conservative.  It directly builds Eyeling AST terms for
 * common RDF parser workloads (N-Triples-style Turtle, simple prefixed triples,
 * N-Quads, and RDF Message Logs) and returns null for richer N3/Turtle/TriG
 * constructs so the full lexer/parser remains the source of truth.
 */

'use strict';

const { N3SyntaxError, decodeN3StringEscapes, isForbiddenIriRefChar } = require('./lexer');
const {
  RDF_NS,
  LOG_NS,
  XSD_NS,
  Blank,
  GraphTerm,
  ListTerm,
  Triple,
  PrefixEnv,
  internIri,
  internLiteral,
  resolveIriRef,
  annotateQuotedGraphTerm,
} = require('./prelude');

const RDF_TYPE = internIri(RDF_NS + 'type');
const LOG_NAME_OF = internIri(LOG_NS + 'nameOf');
const XSD_INTEGER_IRI = XSD_NS + 'integer';
const XSD_INTEGER_LITERAL_SUFFIX = `^^<${XSD_INTEGER_IRI}>`;

const EYMSG_NS = 'https://eyereasoner.github.io/eyeling/vocab/message#';
const EYMSG_IRIS = Object.freeze({
  RDFMessageStream: internIri(`${EYMSG_NS}RDFMessageStream`),
  MessageEnvelope: internIri(`${EYMSG_NS}MessageEnvelope`),
  envelope: internIri(`${EYMSG_NS}envelope`),
  firstEnvelope: internIri(`${EYMSG_NS}firstEnvelope`),
  lastEnvelope: internIri(`${EYMSG_NS}lastEnvelope`),
  orderedEnvelopes: internIri(`${EYMSG_NS}orderedEnvelopes`),
  messageCount: internIri(`${EYMSG_NS}messageCount`),
  offset: internIri(`${EYMSG_NS}offset`),
  nextEnvelope: internIri(`${EYMSG_NS}nextEnvelope`),
  payloadGraph: internIri(`${EYMSG_NS}payloadGraph`),
  payloadKind: internIri(`${EYMSG_NS}payloadKind`),
  empty: internIri(`${EYMSG_NS}empty`),
  nonEmpty: internIri(`${EYMSG_NS}nonEmpty`),
});

const VERSION_LINE_RE = /^\s*(?:@version|VERSION)\s+(["'])(?:1\.1|1\.2|1\.2-basic)(?:-messages)?\1\s*\.?\s*(?:#.*)?$/im;
const MESSAGE_VERSION_LINE_RE = /^\s*(?:@version|VERSION)\s+(["'])(?:1\.1|1\.2|1\.2-basic)-messages\1\s*\.?\s*(?:#.*)?$/im;
const MESSAGE_LINE_RE = /^\s*(?:MESSAGE\b|@message\s*\.?)\s*(?:#.*)?$/i;

function simpleHashText(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

function addOffset(obj, offset) {
  if (!obj || typeof offset !== 'number') return obj;
  Object.defineProperty(obj, '__sourceOffset', {
    value: offset,
    enumerable: false,
    writable: false,
    configurable: true,
  });
  return obj;
}

function skipWs(s, i) {
  while (i < s.length) {
    const code = s.charCodeAt(i);
    if (code !== 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d && code !== 0x0c) break;
    i += 1;
  }
  return i;
}

function maybeDecodeIriRef(raw, offset, prefixes) {
  const iri = raw.includes('\\') ? decodeN3StringEscapes(raw, offset) : raw;
  if (!prefixes.baseIri || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(iri)) return iri;
  return resolveIriRef(iri, prefixes.baseIri || '');
}

function readIriRef(s, i) {
  if (s[i] !== '<' || s[i + 1] === '<') return null;
  let j = i + 1;
  while (j < s.length) {
    const ch = s[j];
    if (ch === '\\') {
      j += 2;
      continue;
    }
    if (ch === '>') return { raw: s.slice(i + 1, j), end: j + 1 };
    if (ch.charCodeAt(0) <= 0x20 || isForbiddenIriRefChar(ch)) return null;
    j += 1;
  }
  throw new N3SyntaxError('Unterminated IRI <...>', i);
}

function readQuoted(s, i) {
  const quote = s[i];
  if (quote !== '"' && quote !== "'") return null;
  const long = s.startsWith(quote.repeat(3), i);
  const start = i;
  if (long) {
    i += 3;
    const contentStart = i;
    let hasEscape = false;
    while (i < s.length) {
      if (s.startsWith(quote.repeat(3), i)) {
        return { text: s.slice(contentStart, i), end: i + 3, hasEscape };
      }
      const ch = s[i];
      if (ch === '\\') {
        hasEscape = true;
        i += 2;
      } else {
        i += 1;
      }
    }
    throw new N3SyntaxError(`Unterminated long string literal ${quote.repeat(3)}...${quote.repeat(3)}`, start);
  }

  i += 1;
  const contentStart = i;
  let hasEscape = false;
  while (i < s.length) {
    const ch = s[i];
    if (ch === '\\') {
      hasEscape = true;
      i += 2;
      continue;
    }
    if (ch === quote) return { text: s.slice(contentStart, i), end: i + 1, hasEscape };
    i += 1;
  }
  throw new N3SyntaxError(`Unterminated string literal ${quote}...${quote}`, start);
}

function readToken(s, i) {
  const start = i;
  while (i < s.length) {
    const ch = s[i];
    if (/\s/.test(ch) || ch === '.' || ch === ',' || ch === ';' || ch === '[' || ch === ']' || ch === '{' || ch === '}' || ch === '(' || ch === ')') break;
    // Let the lexer handle compact paths, adjacent IRIREFs, and local escapes.
    if (ch === '!' || ch === '^' || ch === '<' || ch === '\\') return null;
    i += 1;
  }
  if (i === start) return null;
  return { text: s.slice(start, i), end: i };
}

function expandQNameToken(token, prefixes, usedPrefixes) {
  if (token === 'a') return RDF_NS + 'type';
  const sep = token.indexOf(':');
  if (sep < 0) return null;
  if (sep === 1 && token.charCodeAt(0) === 95) return null;
  const pfx = token.slice(0, sep);
  const local = token.slice(sep + 1);
  const base = prefixes.map[pfx] || '';
  if (!base && pfx !== '') return null;
  if (usedPrefixes && pfx) usedPrefixes.add(pfx);
  return base ? base + local : token;
}

function parseIriOrQName(s, i, prefixes, usedPrefixes) {
  i = skipWs(s, i);
  if (s[i] === '<') {
    const iri = readIriRef(s, i);
    if (!iri) return null;
    return { term: internIri(maybeDecodeIriRef(iri.raw, i, prefixes)), end: iri.end };
  }
  const tok = readToken(s, i);
  if (!tok) return null;
  const expanded = expandQNameToken(tok.text, prefixes, usedPrefixes);
  if (expanded === null) return null;
  return { term: internIri(expanded), end: tok.end };
}

function parseTerm(s, i, prefixes, usedPrefixes, blankPrefix = '') {
  i = skipWs(s, i);
  if (i >= s.length) return null;
  const ch = s[i];

  if (ch === '<') return parseIriOrQName(s, i, prefixes, usedPrefixes);

  if (ch === '_' && s[i + 1] === ':') {
    const tok = readToken(s, i);
    if (!tok) return null;
    let label = tok.text;
    if (blankPrefix) label = blankPrefix + label.slice(2).replace(/[^A-Za-z0-9_]/g, '_');
    return { term: new Blank(label), end: tok.end };
  }

  if (ch === '"' || ch === "'") {
    const q = readQuoted(s, i);
    let end = q.end;
    const rawText = q.text;
    let value = q.hasEscape ? JSON.stringify(decodeN3StringEscapes(rawText, i)) : `"${rawText}"`;

    if (s[end] === '@') {
      let j = end + 1;
      if (!/[A-Za-z]/.test(s[j] || '')) return null;
      while (j < s.length && /[A-Za-z0-9-]/.test(s[j])) j += 1;
      if (s[j] === '-' && s[j + 1] === '-') {
        const dir = s.slice(j + 2, j + 5);
        if ((dir === 'ltr' || dir === 'rtl') && !/[A-Za-z0-9-]/.test(s[j + 5] || '')) j += 5;
      }
      value += s.slice(end, j);
      end = j;
    } else if (s.startsWith('^^', end)) {
      const dt = parseIriOrQName(s, end + 2, prefixes, usedPrefixes);
      if (!dt || !(dt.term && typeof dt.term.value === 'string')) return null;
      value += `^^<${dt.term.value}>`;
      end = dt.end;
    }

    return { term: internLiteral(value), end };
  }

  if (ch === '(') {
    let pos = i + 1;
    const items = [];
    for (;;) {
      pos = skipWs(s, pos);
      if (pos >= s.length) throw new N3SyntaxError('Unterminated collection (...)', i);
      if (s[pos] === ')') return { term: new ListTerm(items), end: pos + 1 };
      const item = parseTerm(s, pos, prefixes, usedPrefixes, blankPrefix);
      if (!item) return null;
      items.push(item.term);
      pos = item.end;
    }
  }

  if (ch === '[' || ch === '{') return null;

  const tok = readToken(s, i);
  if (!tok) return null;
  const word = tok.text;
  if (word === 'true' || word === 'false' || /^-?(?:[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?|\.[0-9]+(?:[eE][+-]?[0-9]+)?)$/.test(word)) {
    return { term: internLiteral(word), end: tok.end };
  }

  const expanded = expandQNameToken(word, prefixes, usedPrefixes);
  if (expanded !== null) return { term: internIri(expanded), end: tok.end };
  return null;
}

function parseDirective(line, prefixes, usedPrefixes) {
  let m = /^\s*@prefix\s+([^\s]+)\s+<([^>]*)>\s*\.\s*(?:#.*)?$/i.exec(line);
  if (!m) m = /^\s*PREFIX\s+([^\s]+)\s+<([^>]*)>\s*\.?\s*(?:#.*)?$/i.exec(line);
  if (m) {
    const raw = m[1];
    if (!raw.endsWith(':')) throw new N3SyntaxError("Invalid @prefix directive: prefix name must end with ':'");
    const pfx = raw.slice(0, -1);
    prefixes.set(pfx, maybeDecodeIriRef(m[2], 0, prefixes));
    if (usedPrefixes && pfx) usedPrefixes.add(pfx);
    return true;
  }

  m = /^\s*@base\s+<([^>]*)>\s*\.\s*(?:#.*)?$/i.exec(line);
  if (!m) m = /^\s*BASE\s+<([^>]*)>\s*\.?\s*(?:#.*)?$/i.exec(line);
  if (m) {
    prefixes.setBase(maybeDecodeIriRef(m[1], 0, prefixes));
    return true;
  }

  return false;
}

// rdf12 says whether RDF compatibility mode is on. With it off, this parser must
// not be more permissive than the N3 parser it stands in for: a VERSION line and
// a fourth (graph) term are both errors there, so refuse the line and let the
// caller fall back rather than accepting silently.
function parseFastStatement(line, prefixes, usedPrefixes, blankPrefix, sourceOffset = null, rdf12 = true) {
  let s = String(line || '');
  const leading = s.length - s.trimStart().length;
  s = s.slice(leading);
  if (!s || s[0] === '#') return [];
  if (VERSION_LINE_RE.test(s)) return rdf12 ? [] : null;
  if (MESSAGE_LINE_RE.test(s)) return rdf12 ? '__MESSAGE__' : null;
  if (parseDirective(s, prefixes, usedPrefixes)) return [];

  let pos = 0;
  const subj = parseTerm(s, pos, prefixes, usedPrefixes, blankPrefix);
  if (!subj) return null;
  pos = subj.end;
  const pred = parseIriOrQName(s, pos, prefixes, usedPrefixes);
  if (!pred) return null;
  pos = pred.end;
  const obj = parseTerm(s, pos, prefixes, usedPrefixes, blankPrefix);
  if (!obj) return null;
  pos = skipWs(s, obj.end);

  let graph = null;
  if (s[pos] !== '.') {
    if (!rdf12) return null;
    const graphTerm = parseIriOrQName(s, pos, prefixes, usedPrefixes);
    if (!graphTerm) return null;
    graph = graphTerm.term;
    pos = skipWs(s, graphTerm.end);
  }
  if (s[pos] !== '.') return null;
  pos = skipWs(s, pos + 1);
  if (pos !== s.length && s[pos] !== '#') return null;

  const triple = addOffset(new Triple(subj.term, pred.term, obj.term), typeof sourceOffset === 'number' ? sourceOffset + leading : sourceOffset);
  if (!graph) return [triple];
  return [addOffset(new Triple(graph, LOG_NAME_OF, annotateQuotedGraphTerm(new GraphTerm([triple]))), sourceOffset)];
}

function lineIterator(text) {
  const s = String(text ?? '');
  let start = 0;
  return {
    *[Symbol.iterator]() {
      for (let i = 0; i <= s.length; i += 1) {
        if (i === s.length || s[i] === '\n' || s[i] === '\r') {
          const line = s.slice(start, i);
          const offset = start;
          if (i < s.length && s[i] === '\r' && s[i + 1] === '\n') i += 1;
          start = i + 1;
          yield { line, offset };
        }
      }
    },
  };
}

function makeDoc(prefixes, triples, label, usedPrefixes) {
  const doc = {
    prefixes,
    triples,
    frules: [],
    brules: [],
    logQueryRules: [],
    label,
  };
  Object.defineProperty(doc, 'usedPrefixes', {
    value: usedPrefixes,
    enumerable: false,
    writable: false,
    configurable: true,
  });
  Object.defineProperty(doc, '__fastRdf', {
    value: true,
    enumerable: false,
    writable: false,
    configurable: true,
  });
  return doc;
}

function parseLineOrAbort(line, prefixes, usedPrefixes, blankPrefix, sourceOffset, rdf12 = true) {
  const parsed = parseFastStatement(line, prefixes, usedPrefixes, blankPrefix, sourceOffset, rdf12);
  if (parsed === null || parsed === '__MESSAGE__') return parsed;
  return parsed;
}

function parseFastRdfText(text, opts = {}) {
  const source = String(text ?? '');
  // Try the fast line parser directly. It returns null on richer multi-line
  // Turtle/N3 constructs, so ordinary complex programs still fall back safely.
  const prefixes = PrefixEnv.newDefault();
  if (opts.baseIri) prefixes.setBase(opts.baseIri);
  const triples = [];
  const usedPrefixes = new Set();
  let sawUsefulLine = false;

  const rdf12 = opts.rdf !== false;

  for (const { line, offset } of lineIterator(source)) {
    const parsed = parseLineOrAbort(line, prefixes, usedPrefixes, '', offset, rdf12);
    if (parsed === null || parsed === '__MESSAGE__') return null;
    if (parsed.length) sawUsefulLine = true;
    triples.push(...parsed);
  }

  const directiveOnly = rdf12
    ? /^\s*(?:@prefix|PREFIX|@base|BASE|@version|VERSION)\b/im
    : /^\s*(?:@prefix|PREFIX|@base|BASE)\b/im;
  if (!sawUsefulLine && !directiveOnly.test(source)) return null;
  return makeDoc(prefixes, triples, opts.label || '<input>', usedPrefixes);
}

function parseFastRdfMessageLog(text, opts = {}) {
  const source = String(text ?? '');
  if (!MESSAGE_VERSION_LINE_RE.test(source)) return null;

  const prefixes = PrefixEnv.newDefault();
  if (opts.baseIri) prefixes.setBase(opts.baseIri);
  const usedPrefixes = new Set();
  const payloads = [[]];
  let current = payloads[0];
  let messageIndex = 1;
  let sawVersion = false;

  for (const { line, offset } of lineIterator(source)) {
    const stripped = String(line || '').trimStart();
    if (!stripped || stripped[0] === '#') continue;
    if (MESSAGE_VERSION_LINE_RE.test(stripped)) {
      sawVersion = true;
      continue;
    }
    if (VERSION_LINE_RE.test(stripped)) continue;
    if (MESSAGE_LINE_RE.test(stripped)) {
      payloads.push([]);
      current = payloads[payloads.length - 1];
      messageIndex += 1;
      continue;
    }

    const blankPrefix = `_:eyeling_m${String(messageIndex).padStart(3, '0')}_`;
    const parsed = parseLineOrAbort(line, prefixes, usedPrefixes, blankPrefix, offset);
    if (parsed === null || parsed === '__MESSAGE__') return null;
    current.push(...parsed);
  }

  if (!sawVersion) return null;

  const hash = simpleHashText(source);
  const base = `urn:eyeling:message-log:${hash}`;
  const stream = internIri(`${base}#stream`);
  const envelopes = payloads.map((unused, idx) => internIri(`${base}#m${String(idx + 1).padStart(3, '0')}`));
  const payloadIris = payloads.map((unused, idx) => internIri(`${base}#m${String(idx + 1).padStart(3, '0')}/payload`));
  const triples = [];

  triples.push(new Triple(stream, RDF_TYPE, EYMSG_IRIS.RDFMessageStream));
  triples.push(new Triple(stream, EYMSG_IRIS.messageCount, internLiteral(`"${payloads.length}"${XSD_INTEGER_LITERAL_SUFFIX}`)));
  if (envelopes.length) {
    triples.push(new Triple(stream, EYMSG_IRIS.orderedEnvelopes, new ListTerm(envelopes)));
    triples.push(new Triple(stream, EYMSG_IRIS.firstEnvelope, envelopes[0]));
    triples.push(new Triple(stream, EYMSG_IRIS.lastEnvelope, envelopes[envelopes.length - 1]));
  }

  for (let idx = 0; idx < payloads.length; idx += 1) {
    const envelope = envelopes[idx];
    const payload = payloadIris[idx];
    const bodyTriples = payloads[idx];
    const hasBody = bodyTriples.length > 0;

    triples.push(new Triple(stream, EYMSG_IRIS.envelope, envelope));
    triples.push(new Triple(envelope, RDF_TYPE, EYMSG_IRIS.MessageEnvelope));
    triples.push(new Triple(envelope, EYMSG_IRIS.offset, internLiteral(`"${idx + 1}"${XSD_INTEGER_LITERAL_SUFFIX}`)));
    triples.push(new Triple(envelope, EYMSG_IRIS.payloadKind, hasBody ? EYMSG_IRIS.nonEmpty : EYMSG_IRIS.empty));
    if (idx + 1 < envelopes.length) triples.push(new Triple(envelope, EYMSG_IRIS.nextEnvelope, envelopes[idx + 1]));
    if (hasBody) {
      triples.push(new Triple(envelope, EYMSG_IRIS.payloadGraph, payload));
      triples.push(new Triple(payload, LOG_NAME_OF, annotateQuotedGraphTerm(new GraphTerm(bodyTriples))));
    }
  }

  return makeDoc(prefixes, triples, opts.label || '<input>', usedPrefixes);
}

// This parser is an optimisation, never an authority: it is line-oriented, so a
// construct spanning lines (a """long string""", say) can make it raise rather
// than return null. Either way the answer is the same — fall back and let the N3
// parser decide, including on what the error is.
function tryParseFastRdfText(text, opts = {}) {
  try {
    if (opts.rdf === false) return parseFastRdfText(text, opts);
    return parseFastRdfMessageLog(text, opts) || parseFastRdfText(text, opts);
  } catch {
    return null;
  }
}

module.exports = { tryParseFastRdfText, parseFastRdfText, parseFastRdfMessageLog };

  };
  __modules["lib/lexer.js"] = function(require, module, exports){
/**
 * Eyeling Reasoner — lexer
 *
 * Tokenizer for the supported N3/Turtle-like syntax. Produces a token stream
 * consumed by lib/parser.js.
 */

'use strict';

class Token {
  constructor(typ, value = null, offset = null) {
    this.typ = typ;
    this.value = value;
    // Codepoint offset in the original source (Array.from(text) index).
    this.offset = offset;
  }
  toString() {
    const loc = typeof this.offset === 'number' ? `@${this.offset}` : '';
    if (this.value == null) return `Token(${this.typ}${loc})`;
    return `Token(${this.typ}${loc}, ${JSON.stringify(this.value)})`;
  }
}

class N3SyntaxError extends SyntaxError {
  constructor(message, offset = null) {
    super(message);
    this.name = 'N3SyntaxError';
    this.offset = offset;
  }
}

function isWs(c) {
  if (c === null || c === undefined) return false;
  const code = c.charCodeAt(0);
  // Fast path for the whitespace used by N3/Turtle inputs.
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d || code === 0x0c;
}

function isAsciiAlphaCode(code) {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isAsciiDigitCode(code) {
  return code >= 48 && code <= 57;
}

function isAsciiAlpha(c) {
  return c !== null && c !== undefined && isAsciiAlphaCode(c.charCodeAt(0));
}

function isAsciiDigit(c) {
  return c !== null && c !== undefined && isAsciiDigitCode(c.charCodeAt(0));
}

// Turtle/N3 prefixed names (PNAME_*) allow many Unicode letters and certain
// punctuation, plus %-escapes and backslash escapes in PN_LOCAL.
//
// The original lexer only accepted ASCII in identifiers, which incorrectly
// rejected valid N3 such as:
//   res:COUNTRY_United%20States rdfs:label "United States".
//   res:CITY_Chañaral rdfs:label "Chañaral".
//
// We implement a grammar-aligned matcher for PN_CHARS* and PLX fragments.
function isHexDigit(c) {
  if (c === null || c === undefined) return false;
  const code = c.charCodeAt(0);
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);
}

function isPnCharsBase(c) {
  // Approximation of PN_CHARS_BASE from the N3 grammar using Unicode properties.
  // Covers most letters used in practice (including ñ) and common scripts.
  if (c === null || c === undefined) return false;
  const code = c.charCodeAt(0);
  if (isAsciiAlphaCode(code)) return true;
  return /\p{L}|\p{Nl}/u.test(c);
}

function isPnCharsU(c) {
  // PN_CHARS_U ::= PN_CHARS_BASE | '_'
  return c === '_' || isPnCharsBase(c);
}

function isPnChars(c) {
  // PN_CHARS ::= PN_CHARS_U | '-' | [0-9] | U+00B7 | [U+0300-U+036F] | [U+203F-U+2040]
  if (c === null || c === undefined) return false;
  const code = c.charCodeAt(0);
  if (isAsciiAlphaCode(code) || isAsciiDigitCode(code) || code === 95 || code === 45) return true;
  if (isPnCharsU(c)) return true;
  if (c === '\u00B7') return true;
  const cp = c.codePointAt(0);
  return (cp >= 0x0300 && cp <= 0x036f) || (cp >= 0x203f && cp <= 0x2040);
}

// PN_LOCAL_ESC from the N3/Turtle grammar.
const PN_LOCAL_ESC_SET = new Set([
  '_',
  '~',
  '.',
  '-',
  '!',
  '$',
  '&',
  "'",
  '(',
  ')',
  '*',
  '+',
  ',',
  ';',
  '=',
  '/',
  '?',
  '#',
  '@',
  '%',
]);

function isIdentChar(c) {
  // Allowed raw chars in PNAME tokens beyond PN_CHARS*: ':' is allowed in PN_LOCAL.
  return c === ':' || isPnChars(c);
}

function isForbiddenNoncharacterCodePoint(cp) {
  return (cp & 0xffff) === 0xfffe || (cp & 0xffff) === 0xffff;
}

function validateEscapedCodePoint(cp, offset = null, escapeKind = 'escape') {
  if (cp === 0x0000) {
    throw new N3SyntaxError(`Invalid string literal: ${escapeKind} U+0000 is not allowed`, offset);
  }
  if (cp >= 0xd800 && cp <= 0xdfff) {
    throw new N3SyntaxError(`Invalid string literal: ${escapeKind} surrogate code points are not allowed`, offset);
  }
  if (isForbiddenNoncharacterCodePoint(cp)) {
    throw new N3SyntaxError(
      `Invalid string literal: ${escapeKind} noncharacter U+${cp
        .toString(16)
        .toUpperCase()
        .padStart(cp <= 0xffff ? 4 : 6, '0')} is not allowed`,
      offset,
    );
  }
}

function decodeN3StringEscapes(s, offset = null) {
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c !== '\\') {
      out += c;
      continue;
    }
    if (i + 1 >= s.length) {
      out += '\\';
      continue;
    }
    const e = s[++i];
    switch (e) {
      case 't':
        out += '\t';
        break;
      case 'n':
        out += '\n';
        break;
      case 'r':
        out += '\r';
        break;
      case 'b':
        out += '\b';
        break;
      case 'f':
        out += '\f';
        break;
      case '"':
        out += '"';
        break;
      case "'":
        out += "'";
        break;
      case '\\':
        out += '\\';
        break;

      case 'u': {
        const hex = s.slice(i + 1, i + 5);
        if (/^[0-9A-Fa-f]{4}$/.test(hex)) {
          const cp = parseInt(hex, 16);
          validateEscapedCodePoint(cp, offset, '\\u');
          out += String.fromCharCode(cp);
          i += 4;
        } else {
          out += '\\u';
        }
        break;
      }

      case 'U': {
        const hex = s.slice(i + 1, i + 9);
        if (/^[0-9A-Fa-f]{8}$/.test(hex)) {
          const cp = parseInt(hex, 16);
          if (cp >= 0 && cp <= 0x10ffff) {
            validateEscapedCodePoint(cp, offset, '\\U');
            out += String.fromCodePoint(cp);
          } else out += '\\U' + hex;
          i += 8;
        } else {
          out += '\\U';
        }
        break;
      }

      default:
        // preserve unknown escapes
        out += '\\' + e;
    }
  }
  return out;
}

function formatCodePoint(cp) {
  return cp
    .toString(16)
    .toUpperCase()
    .padStart(cp <= 0xffff ? 4 : 6, '0');
}

function isForbiddenIriRefChar(c) {
  return (
    c === '<' || c === '>' || c === '"' || c === '{' || c === '}' || c === '|' || c === '^' || c === '`' || c === '\\'
  );
}

function assertValidIriRefCodePoint(cp, offset = null) {
  if (cp <= 0x20) {
    throw new N3SyntaxError(`Invalid IRIREF: character U+${formatCodePoint(cp)} is not allowed inside <...>`, offset);
  }

  if (cp >= 0xd800 && cp <= 0xdfff) {
    throw new N3SyntaxError(
      `Invalid IRIREF: surrogate code point U+${formatCodePoint(cp)} is not allowed inside <...>`,
      offset,
    );
  }

  if (isForbiddenNoncharacterCodePoint(cp)) {
    throw new N3SyntaxError(
      `Invalid IRIREF: noncharacter U+${formatCodePoint(cp)} is not allowed inside <...>`,
      offset,
    );
  }

  const c = String.fromCodePoint(cp);
  if (isForbiddenIriRefChar(c)) {
    throw new N3SyntaxError(`Invalid IRIREF: character ${JSON.stringify(c)} is not allowed inside <...>`, offset);
  }
}

function decodeIriRefEscapes(s, offset = null) {
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c !== '\\') {
      const cp = c.codePointAt(0);
      assertValidIriRefCodePoint(cp, offset);
      out += c;
      continue;
    }

    if (i + 1 >= s.length) {
      throw new N3SyntaxError('Invalid IRIREF: bare backslash is not allowed inside <...>', offset);
    }

    const e = s[++i];
    if (e === 'u') {
      const hex = s.slice(i + 1, i + 5);
      if (!/^[0-9A-Fa-f]{4}$/.test(hex)) {
        throw new N3SyntaxError('Invalid IRIREF: malformed \\u escape inside <...>', offset);
      }
      const cp = parseInt(hex, 16);
      assertValidIriRefCodePoint(cp, offset);
      out += String.fromCodePoint(cp);
      i += 4;
      continue;
    }

    if (e === 'U') {
      const hex = s.slice(i + 1, i + 9);
      if (!/^[0-9A-Fa-f]{8}$/.test(hex)) {
        throw new N3SyntaxError('Invalid IRIREF: malformed \\U escape inside <...>', offset);
      }
      const cp = parseInt(hex, 16);
      if (cp < 0 || cp > 0x10ffff) {
        throw new N3SyntaxError(`Invalid IRIREF: code point U+${hex.toUpperCase()} is out of range`, offset);
      }
      assertValidIriRefCodePoint(cp, offset);
      out += String.fromCodePoint(cp);
      i += 8;
      continue;
    }

    throw new N3SyntaxError(
      `Invalid IRIREF: character ${JSON.stringify('\\' + e)} is not allowed inside <...>`,
      offset,
    );
  }
  return out;
}

function assertValidStringLiteralValue(s, offset = null) {
  for (let i = 0; i < s.length; i++) {
    const cu = s.charCodeAt(i);

    if (cu === 0x0000) {
      throw new N3SyntaxError('Invalid string literal: U+0000 is not allowed', offset);
    }

    // Reject lone UTF-16 surrogates. Valid astral characters appear as a
    // well-formed high+low surrogate pair and are accepted.
    if (cu >= 0xd800 && cu <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : -1;
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        throw new N3SyntaxError('Invalid string literal: unpaired high surrogate is not allowed', offset);
      }
      const cp = ((cu - 0xd800) << 10) + (next - 0xdc00) + 0x10000;
      if (isForbiddenNoncharacterCodePoint(cp)) {
        throw new N3SyntaxError(
          `Invalid string literal: noncharacter U+${cp.toString(16).toUpperCase().padStart(6, '0')} is not allowed`,
          offset,
        );
      }
      i += 1;
      continue;
    }

    if (cu >= 0xdc00 && cu <= 0xdfff) {
      throw new N3SyntaxError('Invalid string literal: unpaired low surrogate is not allowed', offset);
    }

    if (isForbiddenNoncharacterCodePoint(cu)) {
      throw new N3SyntaxError(
        `Invalid string literal: noncharacter U+${cu.toString(16).toUpperCase().padStart(4, '0')} is not allowed`,
        offset,
      );
    }
  }
}

// In the monolithic build, stripQuotes() is defined later in the file and
// function-hoisting makes it available to lex(). In the modular build the
// lexer must provide it locally.
function stripQuotes(lex) {
  if (typeof lex !== 'string') return lex;
  // Handle both short ('...' / "...") and long ('''...''' / """...""") forms.
  if (lex.length >= 6) {
    if (lex.startsWith('"""') && lex.endsWith('"""')) return lex.slice(3, -3);
    if (lex.startsWith("'''") && lex.endsWith("'''")) return lex.slice(3, -3);
  }
  if (lex.length >= 2) {
    const a = lex[0];
    const b = lex[lex.length - 1];
    if ((a === '"' && b === '"') || (a === "'" && b === "'")) return lex.slice(1, -1);
  }
  return lex;
}


// RDF/TriG compatibility is an opt-in syntax-normalization layer, not a new
// reasoning model. Eyeling remains strict N3 by default and N3 internally:
//   - RDF 1.2 triple terms <<( s p o )>> become singleton graph terms { s p o }.
//   - TriG named graph blocks g { ... } become g log:nameOf { ... } .
//   - A top-level default graph block { ... } is unwrapped into ordinary triples.
// This keeps all downstream parsing/reasoning N3-only.
const LOG_NAME_OF_IRI = '<http://www.w3.org/2000/10/swap/log#nameOf>';
const RDF_REIFIES_IRI = '<http://www.w3.org/1999/02/22-rdf-syntax-ns#reifies>';
const RDF_TYPE_IRI = '<http://www.w3.org/1999/02/22-rdf-syntax-ns#type>';
const XSD_INTEGER_IRI = '<http://www.w3.org/2001/XMLSchema#integer>';
const EYMSG_NS = 'https://eyereasoner.github.io/eyeling/vocab/message#';
const EYMSG = Object.freeze({
  RDFMessageStream: `<${EYMSG_NS}RDFMessageStream>`,
  MessageEnvelope: `<${EYMSG_NS}MessageEnvelope>`,
  envelope: `<${EYMSG_NS}envelope>`,
  firstEnvelope: `<${EYMSG_NS}firstEnvelope>`,
  lastEnvelope: `<${EYMSG_NS}lastEnvelope>`,
  orderedEnvelopes: `<${EYMSG_NS}orderedEnvelopes>`,
  messageCount: `<${EYMSG_NS}messageCount>`,
  offset: `<${EYMSG_NS}offset>`,
  nextEnvelope: `<${EYMSG_NS}nextEnvelope>`,
  payloadGraph: `<${EYMSG_NS}payloadGraph>`,
  payloadKind: `<${EYMSG_NS}payloadKind>`,
  empty: `<${EYMSG_NS}empty>`,
  nonEmpty: `<${EYMSG_NS}nonEmpty>`,
});

function normalizeRdfCompatibility(inputText) {
  let text = String(inputText ?? '');

  // Fast path: most Eyeling inputs are ordinary N3 and do not need RDF/TriG
  // surface-syntax normalization. Avoid scanning large files character-by-character
  // unless they actually contain RDF 1.2 triple terms, VERSION directives, or a
  // plausible top-level TriG named graph block.
  const hasTripleTerms = text.includes('<<');
  const hasVersionDirective = /^\s*(?:@version|VERSION)\s+(["'])(?:1\.1|1\.2|1\.2-basic)\1\s*\.?\s*(?:#.*)?$/im.test(text);
  const hasMessageVersionDirective = /^\s*(?:@version|VERSION)\s+(["'])(?:1\.1|1\.2|1\.2-basic)-messages\1\s*\.?\s*(?:#.*)?$/im.test(text);
  const hasNamedGraphCandidate = /(?:^|[.\r\n])\s*(?:GRAPH\s+)?(?:<[^>\r\n]*>|_:[A-Za-z][A-Za-z0-9_-]*|[A-Za-z][A-Za-z0-9_-]*:[^\s{};,.()[\]]*|:[^\s{};,.()[\]]+)\s*\{/m.test(text);
  const hasAnnotationSyntax = /(?:^|\s)~|\{\|/.test(text);

  if (!hasTripleTerms && !hasVersionDirective && !hasMessageVersionDirective && !hasNamedGraphCandidate && !hasAnnotationSyntax) return text;

  function isWordChar(ch) {
    return ch != null && /[A-Za-z0-9_:-]/.test(ch);
  }

  function startsWordAt(s, word, at) {
    return s.startsWith(word, at) && !isWordChar(s[at - 1]) && !isWordChar(s[at + word.length]);
  }

  function readStringAt(s, at) {
    const quote = s[at];
    let i = at;
    let out = quote;
    const long = s.startsWith(quote.repeat(3), i);
    if (long) {
      out = quote.repeat(3);
      i += 3;
      while (i < s.length) {
        if (s.startsWith(quote.repeat(3), i)) {
          out += quote.repeat(3);
          i += 3;
          return { text: out, end: i };
        }
        if (s[i] === '\\' && i + 1 < s.length) {
          out += s.slice(i, i + 2);
          i += 2;
        } else {
          out += s[i++];
        }
      }
      return { text: out, end: i };
    }
    i += 1;
    let escaped = false;
    while (i < s.length) {
      const ch = s[i++];
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === quote) {
        break;
      }
    }
    return { text: out, end: i };
  }

  function readIriAt(s, at) {
    let i = at + 1;
    let out = '<';
    while (i < s.length) {
      const ch = s[i++];
      out += ch;
      if (ch === '>') break;
    }
    return { text: out, end: i };
  }

  function convertTripleTerms(s) {
    let i = 0;
    const reifierTriples = [];

    function startsAt(needle, at = i) {
      return s.startsWith(needle, at);
    }

    function splitTopLevelReifier(body) {
      let depthBrace = 0;
      let depthBracket = 0;
      let depthParen = 0;
      for (let j = 0; j < body.length; j++) {
        const ch = body[j];
        if (ch === '"' || ch === "'") {
          const str = readStringAt(body, j);
          j = str.end - 1;
          continue;
        }
        if (ch === '<') {
          const iri = readIriAt(body, j);
          j = iri.end - 1;
          continue;
        }
        if (ch === '#') {
          while (j < body.length && body[j] !== '\n' && body[j] !== '\r') j += 1;
          continue;
        }
        if (ch === '{') depthBrace += 1;
        else if (ch === '}' && depthBrace > 0) depthBrace -= 1;
        else if (ch === '[') depthBracket += 1;
        else if (ch === ']' && depthBracket > 0) depthBracket -= 1;
        else if (ch === '(') depthParen += 1;
        else if (ch === ')' && depthParen > 0) depthParen -= 1;
        else if (ch === '~' && depthBrace === 0 && depthBracket === 0 && depthParen === 0) {
          return { triple: body.slice(0, j).trim(), reifier: body.slice(j + 1).trim() };
        }
      }
      return { triple: body.trim(), reifier: '' };
    }

    function firstTerm(text) {
      const at = skipWsAndComments(text, 0);
      if (at >= text.length) return '';
      if (text[at] === '<') return readIriAt(text, at).text;
      let j = at;
      while (j < text.length && !/\s/.test(text[j]) && !'{}[](),;.'.includes(text[j])) j += 1;
      return text.slice(at, j);
    }

    function readBalancedTermAt(text, at) {
      const open = text[at];
      const matching = { '{': '}', '[': ']', '(': ')' };
      if (!matching[open]) return null;

      const stack = [matching[open]];
      let j = at + 1;
      while (j < text.length) {
        const ch = text[j];
        if (ch === '"' || ch === "'") {
          const str = readStringAt(text, j);
          j = str.end;
          continue;
        }
        if (ch === '<' && !text.startsWith('<<', j)) {
          const iri = readIriAt(text, j);
          j = iri.end;
          continue;
        }
        if (ch === '#') {
          while (j < text.length && text[j] !== '\n' && text[j] !== '\r') j += 1;
          continue;
        }
        if (matching[ch]) {
          stack.push(matching[ch]);
          j += 1;
          continue;
        }
        if (ch === stack[stack.length - 1]) {
          stack.pop();
          j += 1;
          if (stack.length === 0) return { text: text.slice(at, j), end: j };
          continue;
        }
        j += 1;
      }

      throw new N3SyntaxError(`Unterminated term inside RDF 1.2 triple term, expected ${stack[stack.length - 1]}`);
    }

    function readRdfTripleTermComponent(text, at) {
      const j = skipWsAndComments(text, at);
      if (j >= text.length) return null;
      const ch = text[j];

      if (ch === '<') return readIriAt(text, j);

      if (ch === '"' || ch === "'") {
        const str = readStringAt(text, j);
        let end = str.end;
        let termText = str.text;
        if (text.startsWith('^^', end)) {
          const datatype = readRdfTripleTermComponent(text, end + 2);
          if (datatype) {
            termText += '^^' + datatype.text;
            end = datatype.end;
          }
        } else if (text[end] === '@') {
          let k = end + 1;
          if (/[A-Za-z]/.test(text[k] || '')) {
            while (k < text.length && /[A-Za-z0-9-]/.test(text[k])) k += 1;
            termText += text.slice(end, k);
            end = k;
          }
        }
        return { text: termText, end };
      }

      if (ch === '{' || ch === '[' || ch === '(') return readBalancedTermAt(text, j);

      let k = j;
      while (k < text.length && !/\s/.test(text[k]) && !'{}[](),;'.includes(text[k])) k += 1;
      if (k === j) return null;
      const value = text.slice(j, k);
      if (!value || value.startsWith('@')) return null;
      return { text: value, end: k };
    }

    function validateSingleRdfTripleTerm(rawTriple) {
      const triple = rawTriple.trim();
      if (!triple) throw new N3SyntaxError('RDF 1.2 triple term must contain exactly one subject, predicate, and object');

      let pos = 0;
      for (const label of ['subject', 'predicate', 'object']) {
        const term = readRdfTripleTermComponent(triple, pos);
        if (!term) throw new N3SyntaxError(`RDF 1.2 triple term is missing a ${label}`);
        pos = term.end;
      }

      const rest = skipWsAndComments(triple, pos);
      if (rest >= triple.length) return;

      const found = triple[rest];
      if (found === ',') {
        throw new N3SyntaxError("RDF 1.2 triple terms must contain exactly one object; object lists using ',' are not valid inside <<( ... )>>");
      }
      if (found === ';') {
        throw new N3SyntaxError("RDF 1.2 triple terms must contain exactly one predicate-object pair; ';' is not valid inside <<( ... )>>");
      }
      throw new N3SyntaxError(`RDF 1.2 triple term must contain exactly one subject, predicate, and object; unexpected ${JSON.stringify(triple.slice(rest, rest + 20))}`);
    }

    function graphTermFromTripleBody(rawBody, parenthesized) {
      let body = rawBody.trim();
      if (parenthesized && body.startsWith('(') && body.endsWith(')')) body = body.slice(1, -1).trim();
      const split = splitTopLevelReifier(body);
      const triple = split.triple;
      validateSingleRdfTripleTerm(triple);
      const graph = '{ ' + triple + ' }';
      if (split.reifier) {
        const reifier = firstTerm(split.reifier);
        if (reifier) reifierTriples.push(`${reifier} ${RDF_REIFIES_IRI} ${graph} .`);
      }
      return graph;
    }

    function convertUntil(stopToken) {
      let out = '';
      while (i < s.length) {
        if (stopToken && startsAt(stopToken)) {
          i += stopToken.length;
          return out;
        }
        if (startsAt('<<(')) {
          i += 3;
          out += graphTermFromTripleBody(convertUntil(')>>'), false);
          continue;
        }
        if (startsAt('<<')) {
          i += 2;
          out += graphTermFromTripleBody(convertUntil('>>'), false);
          continue;
        }
        const ch = s[i];
        if (ch === '"' || ch === "'") {
          const str = readStringAt(s, i);
          out += str.text;
          i = str.end;
          continue;
        }
        if (ch === '<') {
          const iri = readIriAt(s, i);
          out += iri.text;
          i = iri.end;
          continue;
        }
        if (ch === '#') {
          while (i < s.length) {
            const c = s[i++];
            out += c;
            if (c === '\n' || c === '\r') break;
          }
          continue;
        }
        out += ch;
        i += 1;
      }
      if (stopToken) throw new N3SyntaxError(`Unterminated RDF 1.2 triple term, expected ${stopToken}`);
      return out;
    }

    const converted = convertUntil(null);
    if (reifierTriples.length === 0) return converted;
    return converted + (converted.endsWith('\n') ? '' : '\n') + reifierTriples.join('\n') + '\n';
  }


  function convertAnnotations(s) {
    let out = '';
    let i = 0;
    let statementStart = true;
    let generatedBlank = 0;

    function readBalancedDelimited(s, at, open, close) {
      if (!s.startsWith(open, at)) return null;
      let j = at + open.length;
      let depth = 1;
      while (j < s.length) {
        const ch = s[j];
        if (ch === '"' || ch === "'") {
          j = readStringAt(s, j).end;
          continue;
        }
        if (ch === '<' && !s.startsWith('<<', j)) {
          j = readIriAt(s, j).end;
          continue;
        }
        if (ch === '#') {
          while (j < s.length && s[j] !== '\n' && s[j] !== '\r') j += 1;
          continue;
        }
        if (s.startsWith(open, j)) {
          depth += 1;
          j += open.length;
          continue;
        }
        if (s.startsWith(close, j)) {
          depth -= 1;
          j += close.length;
          if (depth === 0) return { text: s.slice(at, j), inner: s.slice(at + open.length, j - close.length), end: j };
          continue;
        }
        j += 1;
      }
      throw new N3SyntaxError(`Unterminated RDF annotation block, expected ${close}`);
    }

    function readTermLikeAt(s, at) {
      const j = skipWsAndComments(s, at);
      if (j >= s.length) return null;
      if (s[j] === '<') return readIriAt(s, j);
      if (s[j] === '"' || s[j] === "'") {
        const str = readStringAt(s, j);
        let end = str.end;
        let text = str.text;
        if (s.startsWith('^^', end)) {
          const dt = readTermAt(s, end + 2);
          if (dt) {
            text += '^^' + dt.text;
            end = dt.end;
          }
        } else if (s[end] === '@') {
          let k = end + 1;
          if (/[A-Za-z]/.test(s[k] || '')) {
            while (k < s.length && /[A-Za-z0-9-]/.test(s[k])) k += 1;
            text += s.slice(end, k);
            end = k;
          }
        }
        return { text, end };
      }
      if (s[j] === '{') return readBalancedBlock(s, j);
      if (s[j] === '[') return readBalancedDelimited(s, j, '[', ']');
      if (s[j] === '(') return readBalancedDelimited(s, j, '(', ')');
      return readTermAt(s, j);
    }

    function readAnnotationBlockAt(s, at) {
      if (!s.startsWith('{|', at)) return null;
      return readBalancedDelimited(s, at, '{|', '|}');
    }

    function tryReadAnnotatedTriple(at) {
      const start = skipWsAndComments(s, at);
      if (start >= s.length) return null;
      if (s[start] === '@') return null;
      if (startsWordAt(s, 'PREFIX', start) || startsWordAt(s, 'BASE', start) || startsWordAt(s, 'VERSION', start)) return null;
      if (startsWordAt(s, 'GRAPH', start)) return null;

      const subj = readTermLikeAt(s, start);
      if (!subj) return null;
      let j = skipWsAndComments(s, subj.end);
      const pred = readTermLikeAt(s, j);
      if (!pred) return null;
      j = skipWsAndComments(s, pred.end);
      const obj = readTermLikeAt(s, j);
      if (!obj) return null;
      j = skipWsAndComments(s, obj.end);
      if (s[j] !== '~' && !s.startsWith('{|', j)) return null;

      let reifier = '';
      const annotationBlocks = [];
      while (j < s.length) {
        j = skipWsAndComments(s, j);
        if (s[j] === '~') {
          j += 1;
          j = skipWsAndComments(s, j);
          const term = readTermAt(s, j);
          if (term) {
            reifier = term.text;
            j = term.end;
          } else if (!reifier) {
            reifier = `_:rdfAnnotation${++generatedBlank}`;
          }
          continue;
        }
        if (s.startsWith('{|', j)) {
          const block = readAnnotationBlockAt(s, j);
          const inner = block.inner.trim();
          if (!inner) throw new N3SyntaxError('Empty RDF annotation block is not allowed');
          if (!reifier) reifier = `_:rdfAnnotation${++generatedBlank}`;
          annotationBlocks.push(inner);
          j = block.end;
          continue;
        }
        break;
      }

      const after = skipWsAndComments(s, j);
      if (!['.', ';', ',', '}'].includes(s[after])) return null;
      if (!reifier && annotationBlocks.length === 0) return null;

      const baseTriple = `${subj.text} ${pred.text} ${obj.text}`;
      const graph = `{ ${baseTriple} }`;
      const extra = [];
      if (reifier) extra.push(`${reifier} ${RDF_REIFIES_IRI} ${graph} .`);
      for (const inner of annotationBlocks) {
        if (inner) extra.push(`${reifier} ${inner} .`);
      }

      let continuation = '';
      if (s[after] === ';') continuation = `\n${subj.text} `;
      else if (s[after] === ',') continuation = `\n${subj.text} ${pred.text} `;

      return {
        start,
        end: s[after] === '}' ? after : after + 1,
        text: `${baseTriple} .${extra.length ? '\n' + extra.join('\n') : ''}${continuation}`,
      };
    }

    while (i < s.length) {
      if (statementStart) {
        const converted = tryReadAnnotatedTriple(i);
        if (converted) {
          out += s.slice(i, converted.start) + converted.text;
          i = converted.end;
          statementStart = true;
          continue;
        }
      }

      const ch = s[i];
      if (ch === '"' || ch === "'") {
        const str = readStringAt(s, i);
        out += str.text;
        i = str.end;
        continue;
      }
      if (ch === '<' && !s.startsWith('<<', i)) {
        const iri = readIriAt(s, i);
        out += iri.text;
        i = iri.end;
        continue;
      }
      if (ch === '#') {
        while (i < s.length) {
          const c = s[i++];
          out += c;
          if (c === '\n' || c === '\r') break;
        }
        statementStart = true;
        continue;
      }
      out += ch;
      if (ch === '.' || ch === '{' || ch === '}' || ch === '\n' || ch === '\r') statementStart = true;
      else if (!/\s/.test(ch)) statementStart = false;
      i += 1;
    }

    return out;
  }

  function stripVersionDirectives(s) {
    return s.replace(/^\s*(?:@version|VERSION)\s+(["'])(?:1\.1|1\.2|1\.2-basic)(?:-messages)?\1\s*\.?\s*(?:#.*)?$/gim, '');
  }

  function skipWsAndComments(s, at) {
    let i = at;
    while (i < s.length) {
      if (/\s/.test(s[i])) {
        i += 1;
        continue;
      }
      if (s[i] === '#') {
        while (i < s.length && s[i] !== '\n' && s[i] !== '\r') i += 1;
        continue;
      }
      break;
    }
    return i;
  }

  function readTermAt(s, at) {
    if (s[at] === '<') return readIriAt(s, at);
    let i = at;
    while (i < s.length && !/\s/.test(s[i]) && !'{}[](),;.'.includes(s[i])) i += 1;
    if (i === at) return null;
    const value = s.slice(at, i);
    if (!value || value.startsWith('@')) return null;
    return { text: value, end: i };
  }

  function readBalancedBlock(s, at) {
    if (s[at] !== '{') return null;
    let i = at;
    let depth = 0;
    while (i < s.length) {
      const ch = s[i];
      if (ch === '"' || ch === "'") {
        i = readStringAt(s, i).end;
        continue;
      }
      if (ch === '<') {
        i = readIriAt(s, i).end;
        continue;
      }
      if (ch === '#') {
        while (i < s.length && s[i] !== '\n' && s[i] !== '\r') i += 1;
        continue;
      }
      if (s.startsWith('{|', i)) {
        i += 2;
        while (i < s.length) {
          if (s[i] === '"' || s[i] === "'") {
            i = readStringAt(s, i).end;
            continue;
          }
          if (s[i] === '<' && !s.startsWith('<<', i)) {
            i = readIriAt(s, i).end;
            continue;
          }
          if (s[i] === '#') {
            while (i < s.length && s[i] !== '\n' && s[i] !== '\r') i += 1;
            continue;
          }
          if (s.startsWith('|}', i)) {
            i += 2;
            break;
          }
          i += 1;
        }
        continue;
      }
      if (ch === '{') depth += 1;
      if (ch === '}') {
        depth -= 1;
        i += 1;
        if (depth === 0) return { text: s.slice(at, i), inner: s.slice(at + 1, i - 1), end: i };
        continue;
      }
      i += 1;
    }
    throw new N3SyntaxError('Unterminated RDF/TriG graph block, expected }');
  }

  function normalizeNamedGraphs(s) {
    let out = '';
    let i = 0;
    let statementStart = true;
    let braceDepth = 0;

    while (i < s.length) {
      if (statementStart && braceDepth === 0) {
        const termStart = skipWsAndComments(s, i);
        out += s.slice(i, termStart);
        i = termStart;

        // Preserve directives and keep the scanner at statement-start for
        // following TriG graph blocks. SPARQL-style PREFIX/BASE/VERSION lines
        // have no trailing '.', while @prefix/@base/@version directives do.
        if (startsWordAt(s, 'PREFIX', i) || startsWordAt(s, 'BASE', i) || startsWordAt(s, 'VERSION', i)) {
          let end = i;
          while (end < s.length && s[end] !== '\n' && s[end] !== '\r') end += 1;
          out += s.slice(i, end);
          i = end;
          statementStart = true;
          continue;
        }
        if (s[i] === '@') {
          const lower = s.slice(i, i + 9).toLowerCase();
          if (lower.startsWith('@prefix') || lower.startsWith('@base') || lower.startsWith('@version')) {
            const end = skipOldStyleDirective(s, i);
            out += s.slice(i, end);
            i = end;
            statementStart = true;
            continue;
          }
        }

        // Top-level TriG default graph block: { ... } .
        if (s[i] === '{') {
          const block = readBalancedBlock(s, i);
          const after = skipWsAndComments(s, block.end);
          if (after >= s.length || s[after] === '.') {
            out += block.inner.trim();
            if (block.inner.trim() && !/\n$/.test(block.inner)) out += '\n';
            i = after < s.length && s[after] === '.' ? after + 1 : after;
            statementStart = true;
            continue;
          }
          // It is an ordinary N3 formula subject, not a TriG default graph.
          out += block.text;
          i = block.end;
          statementStart = false;
          continue;
        }

        let graphKeyword = false;
        if (startsWordAt(s, 'GRAPH', i)) {
          graphKeyword = true;
          i += 'GRAPH'.length;
          i = skipWsAndComments(s, i);
        }

        const term = readTermAt(s, i);
        if (term && !['@prefix', '@base', 'PREFIX', 'BASE', 'VERSION'].includes(term.text)) {
          const afterTerm = skipWsAndComments(s, term.end);
          if (s[afterTerm] === '{') {
            const block = readBalancedBlock(s, afterTerm);
            const afterBlock = skipWsAndComments(s, block.end);
            out += `${term.text} ${LOG_NAME_OF_IRI} ${block.text} .`;
            i = afterBlock < s.length && s[afterBlock] === '.' ? afterBlock + 1 : block.end;
            statementStart = true;
            continue;
          }
        }

        // Not TriG named-graph syntax after all; copy the first character and
        // continue as ordinary N3.
        if (graphKeyword) {
          out += 'GRAPH ';
          statementStart = false;
        } else if (i < s.length) {
          const copied = s[i++];
          out += copied;
          if (!/\s/.test(copied)) statementStart = false;
        }
      } else {
        const ch = s[i];
        out += ch;
        if (ch === '"' || ch === "'") {
          const str = readStringAt(s, i);
          out = out.slice(0, -1) + str.text;
          i = str.end;
          continue;
        }
        if (ch === '<') {
          const iri = readIriAt(s, i);
          out = out.slice(0, -1) + iri.text;
          i = iri.end;
          continue;
        }
        if (ch === '#') {
          i += 1;
          while (i < s.length) {
            const c = s[i++];
            out += c;
            if (c === '\n' || c === '\r') break;
          }
          continue;
        }
        if (ch === '{') braceDepth += 1;
        else if (ch === '}' && braceDepth > 0) braceDepth -= 1;
        else if (ch === '.' && braceDepth === 0) statementStart = true;
        else if (!/\s/.test(ch)) statementStart = false;
        i += 1;
      }
    }

    return out;
  }


  function isOnlyWhitespaceAndComments(s) {
    return skipWsAndComments(s, 0) >= s.length;
  }


  function skipOldStyleDirective(s, at) {
    let i = at;
    while (i < s.length) {
      const ch = s[i];
      if (ch === '"' || ch === "'") {
        i = readStringAt(s, i).end;
        continue;
      }
      if (ch === '<') {
        i = readIriAt(s, i).end;
        continue;
      }
      if (ch === '#') {
        while (i < s.length && s[i] !== '\n' && s[i] !== '\r') i += 1;
        continue;
      }
      i += 1;
      if (ch === '.') return i;
    }
    return i;
  }

  function stripDirectivesAndCommentsForEmptiness(s) {
    let out = '';
    let i = 0;
    let statementStart = true;
    while (i < s.length) {
      const ch = s[i];
      if (ch === '"' || ch === "'") {
        const str = readStringAt(s, i);
        out += str.text;
        i = str.end;
        statementStart = false;
        continue;
      }
      if (ch === '<') {
        const iri = readIriAt(s, i);
        out += iri.text;
        i = iri.end;
        statementStart = false;
        continue;
      }
      if (ch === '#') {
        while (i < s.length && s[i] !== '\n' && s[i] !== '\r') i += 1;
        statementStart = true;
        continue;
      }
      if (statementStart) {
        const start = skipWsAndComments(s, i);
        out += s.slice(i, start);
        i = start;
        if (startsWordAt(s, 'PREFIX', i) || startsWordAt(s, 'BASE', i) || startsWordAt(s, 'VERSION', i)) {
          while (i < s.length && s[i] !== '\n' && s[i] !== '\r') i += 1;
          statementStart = true;
          continue;
        }
        if (s[i] === '@') {
          const lower = s.slice(i, i + 9).toLowerCase();
          if (lower.startsWith('@prefix') || lower.startsWith('@base') || lower.startsWith('@version')) {
            i = skipOldStyleDirective(s, i);
            statementStart = true;
            continue;
          }
        }
      }
      out += ch;
      if (ch === '.' || ch === '}' || ch === '\n' || ch === '\r') statementStart = true;
      else if (!/\s/.test(ch)) statementStart = false;
      i += 1;
    }
    return out;
  }

  function simpleHashText(s) {
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i += 1) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(16).padStart(8, '0');
  }

  function rewriteMessageBlankLabels(s, messageIndex) {
    let out = '';
    let i = 0;
    const prefix = `_:eyeling_m${String(messageIndex).padStart(3, '0')}_`;
    while (i < s.length) {
      const ch = s[i];
      if (ch === '"' || ch === "'") {
        const str = readStringAt(s, i);
        out += str.text;
        i = str.end;
        continue;
      }
      if (ch === '<' && !s.startsWith('<<', i)) {
        const iri = readIriAt(s, i);
        out += iri.text;
        i = iri.end;
        continue;
      }
      if (ch === '#') {
        while (i < s.length) {
          const c = s[i++];
          out += c;
          if (c === '\n' || c === '\r') break;
        }
        continue;
      }
      if (s.startsWith('_:', i)) {
        let j = i + 2;
        while (j < s.length && !/\s/.test(s[j]) && !'{}[](),;.'.includes(s[j])) j += 1;
        const label = s.slice(i + 2, j);
        if (label) {
          out += prefix + label.replace(/[^A-Za-z0-9_]/g, '_');
          i = j;
          continue;
        }
      }
      out += ch;
      i += 1;
    }
    return out;
  }

  function findMessageDirectiveAt(s, at) {
    if (startsWordAt(s, 'MESSAGE', at)) return { start: at, end: at + 'MESSAGE'.length };
    if (s.slice(at, at + 8).toLowerCase() === '@message' && !isWordChar(s[at + 8])) {
      let end = at + 8;
      end = skipWsAndComments(s, end);
      if (s[end] === '.') end += 1;
      return { start: at, end };
    }
    return null;
  }

  function splitRdfMessageLog(s) {
    const chunks = [];
    let i = 0;
    let start = 0;
    let braceDepth = 0;
    let bracketDepth = 0;
    let parenDepth = 0;
    let statementStart = true;
    let sawDelimiter = false;

    while (i < s.length) {
      const ch = s[i];
      if (ch === '"' || ch === "'") {
        i = readStringAt(s, i).end;
        statementStart = false;
        continue;
      }
      if (ch === '<' && !s.startsWith('<<', i)) {
        i = readIriAt(s, i).end;
        statementStart = false;
        continue;
      }
      if (ch === '#') {
        while (i < s.length && s[i] !== '\n' && s[i] !== '\r') i += 1;
        statementStart = true;
        continue;
      }
      if (statementStart && braceDepth === 0 && bracketDepth === 0 && parenDepth === 0) {
        const termStart = skipWsAndComments(s, i);
        const msg = findMessageDirectiveAt(s, termStart);
        if (msg) {
          chunks.push(s.slice(start, termStart));
          start = msg.end;
          i = msg.end;
          statementStart = true;
          sawDelimiter = true;
          continue;
        }
        if (termStart !== i) {
          i = termStart;
          continue;
        }
      }
      if (ch === '{') braceDepth += 1;
      else if (ch === '}' && braceDepth > 0) braceDepth -= 1;
      else if (ch === '[') bracketDepth += 1;
      else if (ch === ']' && bracketDepth > 0) bracketDepth -= 1;
      else if (ch === '(') parenDepth += 1;
      else if (ch === ')' && parenDepth > 0) parenDepth -= 1;

      if (ch === '.' && braceDepth === 0 && bracketDepth === 0 && parenDepth === 0) statementStart = true;
      else if (ch === '\n' || ch === '\r') statementStart = true;
      else if (!/\s/.test(ch)) statementStart = false;
      i += 1;
    }

    const tail = s.slice(start);
    if (!sawDelimiter || !isOnlyWhitespaceAndComments(tail)) chunks.push(tail);
    return chunks;
  }

  function normalizeMessageChunk(chunk, messageIndex) {
    let body = String(chunk || '');
    if (hasTripleTerms || body.includes('<<')) body = convertTripleTerms(body);
    if (hasAnnotationSyntax || /(?:^|\s)~|\{\|/.test(body)) {
      body = convertAnnotations(body);
    }
    body = normalizeNamedGraphs(body);
    body = rewriteMessageBlankLabels(body, messageIndex);
    return body.trim();
  }

  function messageChunkHasRdf(body) {
    return !isOnlyWhitespaceAndComments(stripDirectivesAndCommentsForEmptiness(body));
  }

  function normalizeRdfMessageLog(s) {
    const withoutVersion = stripVersionDirectives(s);
    const chunks = splitRdfMessageLog(withoutVersion);
    const hash = simpleHashText(s);
    const base = `urn:eyeling:message-log:${hash}`;
    const stream = `<${base}#stream>`;
    const envelopeIris = chunks.map((unused, idx) => `<${base}#m${String(idx + 1).padStart(3, '0')}>`);
    const payloadIris = chunks.map((unused, idx) => `<${base}#m${String(idx + 1).padStart(3, '0')}/payload>`);
    const out = [];

    out.push(`${stream} ${RDF_TYPE_IRI} ${EYMSG.RDFMessageStream} .`);
    out.push(`${stream} ${EYMSG.messageCount} "${chunks.length}"^^${XSD_INTEGER_IRI} .`);
    if (envelopeIris.length) {
      out.push(`${stream} ${EYMSG.orderedEnvelopes} (${envelopeIris.join(' ')}) .`);
      out.push(`${stream} ${EYMSG.firstEnvelope} ${envelopeIris[0]} .`);
      out.push(`${stream} ${EYMSG.lastEnvelope} ${envelopeIris[envelopeIris.length - 1]} .`);
    }

    for (let idx = 0; idx < chunks.length; idx += 1) {
      const n = idx + 1;
      const envelope = envelopeIris[idx];
      const payload = payloadIris[idx];
      const body = normalizeMessageChunk(chunks[idx], n);
      const hasBody = messageChunkHasRdf(body);

      out.push(`${stream} ${EYMSG.envelope} ${envelope} .`);
      out.push(`${envelope} ${RDF_TYPE_IRI} ${EYMSG.MessageEnvelope} .`);
      out.push(`${envelope} ${EYMSG.offset} "${n}"^^${XSD_INTEGER_IRI} .`);
      out.push(`${envelope} ${EYMSG.payloadKind} ${hasBody ? EYMSG.nonEmpty : EYMSG.empty} .`);
      if (idx + 1 < envelopeIris.length) out.push(`${envelope} ${EYMSG.nextEnvelope} ${envelopeIris[idx + 1]} .`);
      if (hasBody) {
        out.push(`${envelope} ${EYMSG.payloadGraph} ${payload} .`);
        out.push(`${payload} ${LOG_NAME_OF_IRI} {`);
        out.push(body);
        out.push(`} .`);
      }
    }

    return out.join('\n') + '\n';
  }

  if (hasMessageVersionDirective) return normalizeRdfMessageLog(text);

  if (hasTripleTerms) text = convertTripleTerms(text);
  if (hasAnnotationSyntax) text = convertAnnotations(text);
  if (hasVersionDirective || hasMessageVersionDirective) text = stripVersionDirectives(text);
  if (hasVersionDirective || hasMessageVersionDirective || hasNamedGraphCandidate) text = normalizeNamedGraphs(text);
  return text;
}


function isNumericLikeIdentifier(word) {
  if (typeof word !== 'string' || word.length === 0) return false;
  for (let j = 0; j < word.length; j++) {
    const code = word.charCodeAt(j);
    if (!((code >= 48 && code <= 57) || code === 46 || code === 45)) return false;
  }
  return true;
}

function lex(inputText, opts = {}) {
  const rdf = !!(opts && opts.rdf);
  if (rdf) inputText = normalizeRdfCompatibility(inputText);
  // Avoid copying large ASCII/BMP inputs into an Array.  Array.from() is
  // only needed when the text contains surrogate pairs and we want the old
  // code-point iteration behavior for non-BMP characters.
  const hasSurrogates = /[\uD800-\uDFFF]/.test(inputText);
  const inputMayContainInvalidStringChar = hasSurrogates || /[\u0000\uFFFE\uFFFF]/.test(inputText);
  const chars = hasSurrogates ? Array.from(inputText) : inputText;
  const n = chars.length;
  let i = 0;
  const tokens = [];

  function peek(offset = 0) {
    const j = i + offset;
    return j >= 0 && j < n ? chars[j] : null;
  }

  // Read an identifier-like token (prefixed name / blank node id / keyword).
  // Implements the relevant bits of the N3/Turtle grammar for PNAME_*:
  // - Accepts Unicode PN_CHARS*, ':' in local part, and '_' etc.
  // - Accepts percent escapes (%HH) as PLX fragments.
  // - Accepts PN_LOCAL_ESC backslash escapes and decodes them ("\\." -> ".").
  // - Accepts '.' inside a name only when it is not terminal.
  function sliceChars(start, end) {
    return typeof chars === 'string' ? chars.slice(start, end) : chars.slice(start, end).join('');
  }

  function readIdentText(startOffsetForErrors) {
    const start = i;
    let out = null;
    let firstColon;

    function appendRawUntilHere() {
      if (out === null) out = [sliceChars(start, i)];
    }

    while (i < n) {
      const cc = chars[i];
      if (cc === null || cc === undefined || isWs(cc)) break;

      // Hard stops: delimiters cannot appear unescaped inside PNAME tokens.
      if (cc === '{' || cc === '}' || cc === '(' || cc === ')' || cc === '[' || cc === ']' || cc === ';' || cc === ',') break;

      const code = cc.charCodeAt(0);

      // Common ASCII QName/identifier characters. Keep this branch inline so
      // ordinary N3 files do not call through the full Unicode PN_CHARS predicate
      // for every character.
      if (
        code === 58 || // ':'
        code === 95 || // '_'
        code === 45 || // '-'
        (code >= 48 && code <= 57) ||
        (code >= 65 && code <= 90) ||
        (code >= 97 && code <= 122)
      ) {
        if (out !== null) out.push(cc);
        i++;
        continue;
      }

      // A run of dots belongs to the name only if another name character follows.
      if (cc === '.') {
        if (chars[i - 1] === ':') {
          firstColon ??= chars.indexOf(':', start);
          if (i === firstColon + 1) break; // PN_LOCAL cannot start with a raw dot.
        }
        let end = i + 1;
        while (chars[end] === '.') end++;
        const next = chars[end];
        if (next !== '%' && next !== '\\' && !isIdentChar(next)) break;
        if (out !== null) out.push(sliceChars(i, end));
        i = end;
        continue;
      }

      // Percent escape: %HH
      if (cc === '%') {
        const h1 = peek(1);
        const h2 = peek(2);
        if (!isHexDigit(h1) || !isHexDigit(h2)) {
          throw new N3SyntaxError(
            'Invalid percent escape in prefixed name (expected %HH)',
            typeof startOffsetForErrors === 'number' ? startOffsetForErrors : i,
          );
        }
        appendRawUntilHere();
        out.push('%', h1, h2);
        i += 3;
        continue;
      }

      // Backslash escape in PN_LOCAL (PN_LOCAL_ESC)
      if (cc === '\\') {
        const esc = peek(1);
        if (esc !== null && PN_LOCAL_ESC_SET.has(esc)) {
          appendRawUntilHere();
          out.push(esc); // decoded form
          i += 2;
          continue;
        }
        throw new N3SyntaxError(
          'Invalid local name escape (use \\_ \\~ \\. \\- ... per N3 grammar)',
          typeof startOffsetForErrors === 'number' ? startOffsetForErrors : i,
        );
      }

      if (isIdentChar(cc)) {
        if (out !== null) out.push(cc);
        i++;
        continue;
      }

      break;
    }
    return out === null ? sliceChars(start, i) : out.join('');
  }

  while (i < n) {
    const c = peek();
    if (c === null) break;

    // 1) Whitespace
    if (isWs(c)) {
      i++;
      continue;
    }

    // 2) Comments starting with '#'
    if (c === '#') {
      while (i < n && chars[i] !== '\n' && chars[i] !== '\r') i++;
      continue;
    }

    // 3) Two-character operators: => and <=
    if (c === '=') {
      if (peek(1) === '>') {
        tokens.push(new Token('OpImplies', null, i));
        i += 2;
        continue;
      } else {
        // N3 syntactic sugar: '=' means owl:sameAs
        tokens.push(new Token('Equals', null, i));
        i += 1;
        continue;
      }
    }

    if (c === '<') {
      if (peek(1) === '=') {
        tokens.push(new Token('OpImpliedBy', null, i));
        i += 2;
        continue;
      }
      const start = i;
      const canInvert = peek(1) === '-';
      i++; // skip '<'
      while (i < n && chars[i] !== '>') {
        const cc = chars[i];
        if (canInvert && (cc.charCodeAt(0) <= 0x20 || (cc !== '\\' && isForbiddenIriRefChar(cc)))) break;
        i++;
      }
      if (chars[i] !== '>') {
        // A complete IRIREF such as <-p> takes precedence over the shorter <- token.
        if (canInvert) {
          tokens.push(new Token('OpPredInvert', null, start));
          i = start + 2;
          continue;
        }
        throw new N3SyntaxError('Unterminated IRI <...>', start);
      }
      const iri = decodeIriRefEscapes(sliceChars(start + 1, i), start);
      i++; // skip '>'
      tokens.push(new Token('IriRef', iri, start));
      continue;
    }

    // 4) Path + datatype operators: !, ^, ^^
    if (c === '!') {
      tokens.push(new Token('OpPathFwd', null, i));
      i += 1;
      continue;
    }
    if (c === '^') {
      if (peek(1) === '^') {
        tokens.push(new Token('HatHat', null, i));
        i += 2;
        continue;
      }
      tokens.push(new Token('OpPathRev', null, i));
      i += 1;
      continue;
    }

    // 5) Numeric literal (integer, decimal, or double). Turtle/N3 numeric
    // literals may have a leading sign and decimals may start with '.', e.g.
    // '+42' and '.5'.  Reject repeated decimal points so '1.2.3'
    // cannot be misread as one impossible numeric-like token.
    if (
      isAsciiDigit(c) ||
      ((c === '+' || c === '-') && (isAsciiDigit(peek(1)) || (peek(1) === '.' && isAsciiDigit(peek(2))))) ||
      (c === '.' && isAsciiDigit(peek(1)) && !isAsciiDigit(peek(-1)))
    ) {
      const start = i;
      const numChars = [];

      if (chars[i] === '+' || chars[i] === '-') {
        numChars.push(chars[i]);
        i++;
      }

      if (chars[i] === '.') {
        numChars.push('.');
        i++;
        while (i < n && isAsciiDigit(chars[i])) {
          numChars.push(chars[i]);
          i++;
        }
      } else {
        while (i < n && isAsciiDigit(chars[i])) {
          numChars.push(chars[i]);
          i++;
        }
        if (i < n && chars[i] === '.') {
          const next = i + 1 < n ? chars[i + 1] : null;
          let exponentAfterDot = false;
          if (next === 'e' || next === 'E') {
            let j = i + 2;
            if (j < n && (chars[j] === '+' || chars[j] === '-')) j++;
            exponentAfterDot = j < n && isAsciiDigit(chars[j]);
          }
          if (isAsciiDigit(next) || exponentAfterDot) {
            numChars.push('.');
            i++;
            while (i < n && isAsciiDigit(chars[i])) {
              numChars.push(chars[i]);
              i++;
            }
          }
        }
      }

      if (i < n && chars[i] === '.' && i + 1 < n && isAsciiDigit(chars[i + 1])) {
        throw new N3SyntaxError('Malformed numeric literal: multiple decimal points', start);
      }

      // Optional exponent part: e.g., 1e0, 1.1e-3, .5E+0.
      if (i < n && (chars[i] === 'e' || chars[i] === 'E')) {
        let j = i + 1;
        if (j < n && (chars[j] === '+' || chars[j] === '-')) j++;
        if (j < n && isAsciiDigit(chars[j])) {
          numChars.push(chars[i]); // e/E
          i++;
          if (i < n && (chars[i] === '+' || chars[i] === '-')) {
            numChars.push(chars[i]);
            i++;
          }
          while (i < n && isAsciiDigit(chars[i])) {
            numChars.push(chars[i]);
            i++;
          }
        }
      }

      if (i < n && chars[i] === '.' && i + 1 < n && isAsciiDigit(chars[i + 1])) {
        throw new N3SyntaxError('Malformed numeric literal: multiple decimal points', start);
      }

      tokens.push(new Token('Literal', numChars.join(''), start));
      continue;
    }

    // 6) Single-character punctuation.  Use a switch rather than allocating a
    // mapping object for every punctuation token in large inputs.
    switch (c) {
      case '{':
        tokens.push(new Token('LBrace', null, i));
        i++;
        continue;
      case '}':
        tokens.push(new Token('RBrace', null, i));
        i++;
        continue;
      case '(':
        tokens.push(new Token('LParen', null, i));
        i++;
        continue;
      case ')':
        tokens.push(new Token('RParen', null, i));
        i++;
        continue;
      case '[':
        tokens.push(new Token('LBracket', null, i));
        i++;
        continue;
      case ']':
        tokens.push(new Token('RBracket', null, i));
        i++;
        continue;
      case ';':
        tokens.push(new Token('Semicolon', null, i));
        i++;
        continue;
      case ',':
        tokens.push(new Token('Comma', null, i));
        i++;
        continue;
      case '.':
        tokens.push(new Token('Dot', null, i));
        i++;
        continue;
      default:
        break;
    }

    // String literal: short "..." or long """..."""
    if (c === '"') {
      const start = i;

      // Long string literal """ ... """
      if (peek(1) === '"' && peek(2) === '"') {
        i += 3; // consume opening """
        const sChars = [];
        let closed = false;
        while (i < n) {
          const cc = chars[i];

          // Preserve escapes verbatim (same behavior as short strings)
          if (cc === '\\') {
            i++;
            if (i < n) {
              const esc = chars[i];
              i++;
              sChars.push('\\');
              sChars.push(esc);
            } else {
              sChars.push('\\');
            }
            continue;
          }

          // In long strings, a run of >= 3 delimiter quotes terminates the literal.
          // Any extra quotes beyond the final 3 are part of the content.
          if (cc === '"') {
            let run = 0;
            while (i + run < n && chars[i + run] === '"') run++;

            if (run >= 3) {
              for (let k = 0; k < run - 3; k++) sChars.push('"');
              i += run; // consume content quotes (if any) + closing delimiter
              closed = true;
              break;
            }

            for (let k = 0; k < run; k++) sChars.push('"');
            i += run;
            continue;
          }

          sChars.push(cc);
          i++;
        }
        if (!closed) throw new N3SyntaxError('Unterminated long string literal """..."""', start);
        const raw = '"""' + sChars.join('') + '"""';
        const decoded = decodeN3StringEscapes(stripQuotes(raw), start);
        assertValidStringLiteralValue(decoded, start);
        const s = JSON.stringify(decoded); // canonical short quoted form
        tokens.push(new Token('Literal', s, start));
        continue;
      }

      // Short string literal " ... ".  Most data files contain plain
      // unescaped labels; keep that path slice-based and avoid building an
      // intermediate character array + raw quoted string.
      i++; // consume opening "
      const contentStart = i;
      let sChars = null;
      let closed = false;
      while (i < n) {
        const cc = chars[i];
        i++;
        if (cc === '\\') {
          if (sChars === null) sChars = [sliceChars(contentStart, i - 1)];
          if (i < n) {
            const esc = chars[i];
            i++;
            sChars.push('\\');
            sChars.push(esc);
          } else {
            sChars.push('\\');
          }
          continue;
        }
        if (cc === '\n' || cc === '\r') {
          throw new N3SyntaxError('Unescaped newline in short string literal', start);
        }
        if (cc === '"') {
          closed = true;
          break;
        }
        if (sChars !== null) sChars.push(cc);
      }
      if (!closed) throw new N3SyntaxError('Unterminated short string literal "..."', start);
      const rawContent = sChars === null ? sliceChars(contentStart, i - 1) : sChars.join('');
      const decoded = sChars === null ? rawContent : decodeN3StringEscapes(rawContent, start);
      if (sChars !== null || inputMayContainInvalidStringChar) assertValidStringLiteralValue(decoded, start);
      const s = JSON.stringify(decoded); // canonical short quoted form
      tokens.push(new Token('Literal', s, start));
      continue;
    }

    // String literal: short '...' or long '''...'''
    if (c === "'") {
      const start = i;

      // Long string literal ''' ... '''
      if (peek(1) === "'" && peek(2) === "'") {
        i += 3; // consume opening '''
        const sChars = [];
        let closed = false;
        while (i < n) {
          const cc = chars[i];

          // Preserve escapes verbatim (same behavior as short strings)
          if (cc === '\\') {
            i++;
            if (i < n) {
              const esc = chars[i];
              i++;
              sChars.push('\\');
              sChars.push(esc);
            } else {
              sChars.push('\\');
            }
            continue;
          }

          // In long strings, a run of >= 3 delimiter quotes terminates the literal.
          // Any extra quotes beyond the final 3 are part of the content.
          if (cc === "'") {
            let run = 0;
            while (i + run < n && chars[i + run] === "'") run++;

            if (run >= 3) {
              for (let k = 0; k < run - 3; k++) sChars.push("'");
              i += run; // consume content quotes (if any) + closing delimiter
              closed = true;
              break;
            }

            for (let k = 0; k < run; k++) sChars.push("'");
            i += run;
            continue;
          }

          sChars.push(cc);
          i++;
        }
        if (!closed) throw new N3SyntaxError("Unterminated long string literal '''...'''", start);
        const raw = "'''" + sChars.join('') + "'''";
        const decoded = decodeN3StringEscapes(stripQuotes(raw), start);
        assertValidStringLiteralValue(decoded, start);
        const s = JSON.stringify(decoded); // canonical short quoted form
        tokens.push(new Token('Literal', s, start));
        continue;
      }

      // Short string literal ' ... '
      i++; // consume opening '
      const contentStart = i;
      let sChars = null;
      let closed = false;
      while (i < n) {
        const cc = chars[i];
        i++;
        if (cc === '\\') {
          if (sChars === null) sChars = [sliceChars(contentStart, i - 1)];
          if (i < n) {
            const esc = chars[i];
            i++;
            sChars.push('\\');
            sChars.push(esc);
          } else {
            sChars.push('\\');
          }
          continue;
        }
        if (cc === '\n' || cc === '\r') {
          throw new N3SyntaxError('Unescaped newline in short string literal', start);
        }
        if (cc === "'") {
          closed = true;
          break;
        }
        if (sChars !== null) sChars.push(cc);
      }
      if (!closed) throw new N3SyntaxError("Unterminated short string literal '...'", start);
      const rawContent = sChars === null ? sliceChars(contentStart, i - 1) : sChars.join('');
      const decoded = sChars === null ? rawContent : decodeN3StringEscapes(rawContent, start);
      if (sChars !== null || inputMayContainInvalidStringChar) assertValidStringLiteralValue(decoded, start);
      const s = JSON.stringify(decoded); // canonical short quoted form
      tokens.push(new Token('Literal', s, start));
      continue;
    }

    // Variable ?name
    if (c === '?') {
      const start = i;
      i++;
      const name = readIdentText(start);
      if (!name) {
        throw new N3SyntaxError("Expected variable name after '?'.", start);
      }
      tokens.push(new Token('Var', name, start));
      continue;
    }

    // Directives: @prefix, @base (and language tags after string literals)
    if (c === '@') {
      const start = i;
      const prevTok = tokens.length ? tokens[tokens.length - 1] : null;
      const prevWasQuotedLiteral =
        prevTok && prevTok.typ === 'Literal' && typeof prevTok.value === 'string' && prevTok.value.startsWith('"');

      i++; // consume '@'

      if (prevWasQuotedLiteral) {
        // N3 grammar production LANGTAG:
        //   "@" [a-zA-Z]+ ("-" [a-zA-Z0-9]+)*
        const tagChars = [];
        let cc = peek();
        if (cc === null || !isAsciiAlpha(cc)) {
          throw new N3SyntaxError("Invalid language tag (expected [A-Za-z] after '@')", start);
        }
        while ((cc = peek()) !== null && isAsciiAlpha(cc)) {
          tagChars.push(cc);
          i++;
        }
        while (peek() === '-') {
          if (peek(1) === '-') {
            const dir = sliceChars(i + 2, i + 5);
            const afterDir = peek(5);
            if ((dir === 'ltr' || dir === 'rtl') && (afterDir === null || !/[A-Za-z0-9-]/.test(afterDir))) {
              tagChars.push('--', dir);
              i += 5;
              break;
            }
            throw new N3SyntaxError('Invalid language direction (expected --ltr or --rtl)', start);
          }

          tagChars.push('-');
          i++; // consume '-'
          const segChars = [];
          while ((cc = peek()) !== null && /[A-Za-z0-9]/.test(cc)) {
            segChars.push(cc);
            i++;
          }
          if (!segChars.length) {
            throw new N3SyntaxError("Invalid language tag (expected [A-Za-z0-9]+ after '-')", start);
          }
          tagChars.push(...segChars);
        }
        tokens.push(new Token('LangTag', tagChars.join(''), start));
        continue;
      }

      // Otherwise, treat as a directive (@prefix, @base)
      const wordChars = [];
      let cc;
      while ((cc = peek()) !== null && isAsciiAlpha(cc)) {
        wordChars.push(cc);
        i++;
      }
      const word = wordChars.join('');
      if (word === 'prefix') tokens.push(new Token('AtPrefix', null, start));
      else if (word === 'base') tokens.push(new Token('AtBase', null, start));
      else throw new N3SyntaxError(`Unknown directive @${word}`, start);
      continue;
    }

    // 7) Identifiers / keywords / QNames
    const start = i;
    const word = readIdentText(start);
    if (!word) {
      throw new N3SyntaxError(`Unexpected char: ${JSON.stringify(c)}`, i);
    }
    if (word === 'true' || word === 'false') {
      tokens.push(new Token('Literal', word, start));
    } else if (isNumericLikeIdentifier(word)) {
      tokens.push(new Token('Literal', word, start));
    } else {
      tokens.push(new Token('Ident', word, start));
    }
  }

  tokens.push(new Token('EOF', null, n));
  return tokens;
}

module.exports = { Token, N3SyntaxError, lex, normalizeRdfCompatibility, decodeN3StringEscapes, isForbiddenIriRefChar };

  };
  __modules["lib/multisource.js"] = function(require, module, exports){
/**
 * Eyeling Reasoner — multi-source parsing helpers
 *
 * These helpers let the CLI/API parse several N3 documents independently and
 * merge their parsed ASTs before reasoning. This avoids building one giant N3
 * string while preserving the existing lexer/parser/engine pipeline.
 */

'use strict';

const { lex } = require('./lexer');
const { Parser } = require('./parser');
const { tryParseFastRdfText } = require('./fast_rdf');
const {
  Blank,
  ListTerm,
  OpenListTerm,
  GraphTerm,
  Triple,
  Rule,
  PrefixEnv,
  annotateQuotedGraphTerm,
} = require('./prelude');

function emptyParsedDocument() {
  return {
    prefixes: PrefixEnv.newDefault(),
    triples: [],
    frules: [],
    brules: [],
    logQueryRules: [],
  };
}

function lineStartsForText(text) {
  const starts = [0];
  const str = String(text);
  for (let i = 0; i < str.length; i++) {
    const c = str[i];
    if (c === '\n') starts.push(i + 1);
    else if (c === '\r') {
      starts.push(i + 1 < str.length && str[i + 1] === '\n' ? i + 2 : i + 1);
      if (i + 1 < str.length && str[i + 1] === '\n') i++;
    }
  }
  return starts;
}

function offsetToLine(lineStarts, offset) {
  if (typeof offset !== 'number') return null;
  let lo = 0;
  let hi = lineStarts.length;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid] <= offset) lo = mid;
    else hi = mid;
  }
  return lo + 1;
}

function annotateSourceLocation(obj, lineStarts, label) {
  if (!obj || typeof obj.__sourceOffset !== 'number') return obj;
  const line = offsetToLine(lineStarts, obj.__sourceOffset);
  Object.defineProperty(obj, '__source', {
    value: { label, line },
    enumerable: false,
    writable: false,
    configurable: true,
  });
  return obj;
}

function annotateParsedSourceLocations(doc, text, label) {
  const lineStarts = lineStartsForText(text);
  for (const tr of doc.triples || []) annotateSourceLocation(tr, lineStarts, label);
  for (const r of doc.frules || []) annotateSourceLocation(r, lineStarts, label);
  for (const r of doc.brules || []) annotateSourceLocation(r, lineStarts, label);
  for (const r of doc.logQueryRules || []) annotateSourceLocation(r, lineStarts, label);
}

function copySourceMetadata(from, to) {
  if (!from || !to) return to;
  for (const key of ['__sourceOffset', '__source']) {
    if (Object.prototype.hasOwnProperty.call(from, key)) {
      Object.defineProperty(to, key, {
        value: from[key],
        enumerable: false,
        writable: false,
        configurable: true,
      });
    }
  }
  return to;
}

function prefixesUsedInTokens(tokens, prefEnv) {
  const used = new Set();
  const toks = Array.isArray(tokens) ? tokens : [];
  const prefixes = prefEnv && prefEnv.map ? prefEnv.map : {};

  function maybeAddFromQName(name) {
    if (typeof name !== 'string') return;
    if (!name.includes(':')) return;
    if (name.startsWith('_:')) return; // blank node

    // Split only on the first ':'; the empty prefix is valid for ":foo".
    const idx = name.indexOf(':');
    const p = name.slice(0, idx);

    // Ignore strings like "http://..." unless that prefix is actually defined.
    if (!Object.prototype.hasOwnProperty.call(prefixes, p)) return;

    used.add(p);
  }

  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (!t) continue;

    // Skip @prefix ... .
    if (t.typ === 'AtPrefix') {
      while (i < toks.length && toks[i].typ !== 'Dot' && toks[i].typ !== 'EOF') i++;
      continue;
    }

    // Skip @base ... .
    if (t.typ === 'AtBase') {
      while (i < toks.length && toks[i].typ !== 'Dot' && toks[i].typ !== 'EOF') i++;
      continue;
    }

    // Skip SPARQL/Turtle PREFIX pfx: <iri>
    if (
      t.typ === 'Ident' &&
      typeof t.value === 'string' &&
      t.value.toLowerCase() === 'prefix' &&
      toks[i + 1] &&
      toks[i + 1].typ === 'Ident' &&
      typeof toks[i + 1].value === 'string' &&
      toks[i + 1].value.endsWith(':') &&
      toks[i + 2] &&
      (toks[i + 2].typ === 'IriRef' || toks[i + 2].typ === 'Ident')
    ) {
      i += 2;
      continue;
    }

    // Skip SPARQL BASE <iri>
    if (
      t.typ === 'Ident' &&
      typeof t.value === 'string' &&
      t.value.toLowerCase() === 'base' &&
      toks[i + 1] &&
      toks[i + 1].typ === 'IriRef'
    ) {
      i += 1;
      continue;
    }

    // Count QNames in identifiers, including datatypes like xsd:integer.
    if (t.typ === 'Ident') maybeAddFromQName(t.value);
  }

  return used;
}

function parseN3Text(text, opts = {}) {
  const {
    baseIri = '',
    label = '<input>',
    keepSourceArtifacts = true,
    collectUsedPrefixes = false,
    sourceLocations = false,
    rdf = false,
  } = opts || {};

  // The fast line parser is all-or-nothing: it returns null on anything it cannot
  // handle, so try it for every source and not just in RDF compatibility mode.
  // It is told which mode it is in, because with RDF 1.2 off it must reject the
  // same constructs the N3 parser does instead of accepting them silently.
  const fastDoc = tryParseFastRdfText(text, { baseIri, label, rdf });
  if (fastDoc) {
    if (sourceLocations) annotateParsedSourceLocations(fastDoc, text, label);
    if (keepSourceArtifacts) fastDoc.text = text;
    return fastDoc;
  }

  const tokens = lex(text, { rdf });
  const parser = new Parser(tokens, { sourceOffsets: sourceLocations });
  if (baseIri) parser.prefixes.setBase(baseIri);
  const [prefixes, triples, frules, brules, logQueryRules] = parser.parseDocument();

  const doc = { prefixes, triples, frules, brules, logQueryRules, label };
  if (sourceLocations) annotateParsedSourceLocations(doc, text, label);

  if (collectUsedPrefixes) {
    Object.defineProperty(doc, 'usedPrefixes', {
      value: prefixesUsedInTokens(tokens, prefixes),
      enumerable: false,
      writable: false,
      configurable: true,
    });
  }

  if (keepSourceArtifacts) {
    doc.tokens = tokens;
    doc.text = text;
  }

  return doc;
}

function sourceBlankPrefix(sourceIndex) {
  return `_:src${sourceIndex}_`;
}

function scopedBlankLabel(label, sourceIndex, mapping) {
  const key = String(label || '');
  let out = mapping.get(key);
  if (out) return out;

  const bare = key.startsWith('_:') ? key.slice(2) : key;
  out = sourceBlankPrefix(sourceIndex) + bare;
  mapping.set(key, out);
  return out;
}

function scopeBlankNodesInDocument(doc, sourceIndex) {
  const mapping = new Map();

  function cloneTerm(term) {
    if (term instanceof Blank) return new Blank(scopedBlankLabel(term.label, sourceIndex, mapping), term.blankNodeKind);
    if (term instanceof ListTerm) return new ListTerm(term.elems.map(cloneTerm));
    if (term instanceof OpenListTerm) return new OpenListTerm(term.prefix.map(cloneTerm), term.tailVar);
    if (term instanceof GraphTerm) return annotateQuotedGraphTerm(new GraphTerm(term.triples.map(cloneTriple)));
    return term;
  }

  function cloneTriple(triple) {
    return copySourceMetadata(triple, new Triple(cloneTerm(triple.s), cloneTerm(triple.p), cloneTerm(triple.o)));
  }

  function cloneRule(rule) {
    const headBlankLabels = new Set();
    if (rule && rule.headBlankLabels instanceof Set) {
      for (const label of rule.headBlankLabels) headBlankLabels.add(scopedBlankLabel(label, sourceIndex, mapping));
    }

    const out = copySourceMetadata(
      rule,
      new Rule(
        (rule.premise || []).map(cloneTriple),
        (rule.conclusion || []).map(cloneTriple),
        rule.isForward,
        rule.isFuse,
        headBlankLabels,
      ),
    );

    if (rule && Object.prototype.hasOwnProperty.call(rule, '__dynamicConclusionTerm')) {
      Object.defineProperty(out, '__dynamicConclusionTerm', {
        value: cloneTerm(rule.__dynamicConclusionTerm),
        enumerable: false,
        writable: false,
        configurable: true,
      });
    }

    return out;
  }

  const out = {
    prefixes: doc.prefixes,
    triples: (doc.triples || []).map(cloneTriple),
    frules: (doc.frules || []).map(cloneRule),
    brules: (doc.brules || []).map(cloneRule),
    logQueryRules: (doc.logQueryRules || []).map(cloneRule),
    label: doc.label,
  };

  if (doc.usedPrefixes instanceof Set) {
    Object.defineProperty(out, 'usedPrefixes', {
      value: new Set(doc.usedPrefixes),
      enumerable: false,
      writable: false,
      configurable: true,
    });
  }
  if (Object.prototype.hasOwnProperty.call(doc, 'tokens')) out.tokens = doc.tokens;
  if (Object.prototype.hasOwnProperty.call(doc, 'text')) out.text = doc.text;

  return out;
}

function mergePrefixEnvs(target, source) {
  if (!source) return target;
  const map = source.map || {};
  for (const [prefix, iri] of Object.entries(map)) {
    // Every parser starts with an empty default namespace. Do not let a later
    // source that never declared ':' erase a useful default namespace from an
    // earlier source; prefix merging is for output readability only.
    if (iri || !Object.prototype.hasOwnProperty.call(target.map, prefix)) target.set(prefix, iri);
  }
  if (source.baseIri) target.setBase(source.baseIri);
  return target;
}

// push(...array) gives every element its own stack argument slot, so a document
// with more than ~128k triples overflows V8's argument limit. Append in a loop.
function appendAll(target, source) {
  if (!source) return target;
  for (let i = 0; i < source.length; i++) target.push(source[i]);
  return target;
}

function mergeParsedDocuments(docs, opts = {}) {
  const documents = Array.isArray(docs) ? docs : [];
  const scopeBlankNodes = typeof opts.scopeBlankNodes === 'boolean' ? opts.scopeBlankNodes : documents.length > 1;
  const keepSources = !!opts.keepSources || !!opts.keepSourceArtifacts;

  const merged = emptyParsedDocument();
  const mergedSources = keepSources ? [] : null;

  for (let i = 0; i < documents.length; i++) {
    const originalDoc = documents[i] || emptyParsedDocument();
    const doc = scopeBlankNodes ? scopeBlankNodesInDocument(originalDoc, i + 1) : originalDoc;

    mergePrefixEnvs(merged.prefixes, doc.prefixes);
    appendAll(merged.triples, doc.triples);
    appendAll(merged.frules, doc.frules);
    appendAll(merged.brules, doc.brules);
    appendAll(merged.logQueryRules, doc.logQueryRules);

    if (doc.usedPrefixes instanceof Set) {
      if (!(merged.usedPrefixes instanceof Set)) {
        Object.defineProperty(merged, 'usedPrefixes', {
          value: new Set(),
          enumerable: false,
          writable: false,
          configurable: true,
        });
      }
      for (const pfx of doc.usedPrefixes) merged.usedPrefixes.add(pfx);
    }

    if (keepSources) mergedSources.push(doc);
  }

  if (keepSources) {
    Object.defineProperty(merged, 'sources', {
      value: mergedSources,
      enumerable: false,
      writable: false,
      configurable: true,
    });
  }

  return merged;
}

function isN3SourceListInput(input) {
  return !!(input && typeof input === 'object' && !Array.isArray(input) && Array.isArray(input.sources));
}

function normalizeN3SourceItem(source, index) {
  const sourceNumber = index + 1;
  if (typeof source === 'string') {
    return { text: source, label: `<source ${sourceNumber}>`, baseIri: '' };
  }
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    throw new TypeError('Each N3 source must be a string or an object with an n3/text field');
  }

  const text = typeof source.n3 === 'string' ? source.n3 : typeof source.text === 'string' ? source.text : null;
  if (text === null) throw new TypeError('Each N3 source object must provide an n3 or text string');

  return {
    text,
    label: typeof source.label === 'string' && source.label ? source.label : `<source ${sourceNumber}>`,
    baseIri: typeof source.baseIri === 'string' ? source.baseIri : '',
  };
}

function parseN3SourceList(input, opts = {}) {
  if (!isN3SourceListInput(input)) return null;
  const sources = input.sources.map(normalizeN3SourceItem);
  const defaultBaseIri = typeof opts.baseIri === 'string' ? opts.baseIri : '';
  const parsed = sources.map((source) =>
    parseN3Text(source.text, {
      label: source.label,
      baseIri: source.baseIri || (sources.length === 1 ? defaultBaseIri : ''),
      collectUsedPrefixes: true,
      keepSourceArtifacts: !!opts.keepSourceArtifacts,
      sourceLocations: !!opts.sourceLocations,
      rdf: !!opts.rdf,
    }),
  );
  return mergeParsedDocuments(parsed, {
    scopeBlankNodes: typeof input.scopeBlankNodes === 'boolean' ? input.scopeBlankNodes : parsed.length > 1,
    keepSources: !!opts.keepSourceArtifacts,
  });
}

module.exports = {
  emptyParsedDocument,
  parseN3Text,
  mergeParsedDocuments,
  scopeBlankNodesInDocument,
  prefixesUsedInTokens,
  isN3SourceListInput,
  parseN3SourceList,
};

  };
  __modules["lib/parser.js"] = function(require, module, exports){
/**
 * Eyeling Reasoner — parser
 *
 * Parser for the supported N3 syntax. Turns tokens into the internal term and
 * formula representation used by the engine.
 */

'use strict';

const {
  RDF_NS,
  OWL_NS,
  LOG_NS,
  resolveIriRef,
  Iri,
  Literal,
  Var,
  Blank,
  ListTerm,
  GraphTerm,
  Triple,
  Rule,
  internIri,
  internLiteral,
  PrefixEnv,
  collectBlankLabelsInTriples,
  isLogImplies,
  isLogImpliedBy,
  isLogQuery,
  annotateQuotedGraphTerm,
} = require('./prelude');

const { N3SyntaxError } = require('./lexer');
const { liftBlankRuleVars } = require('./rules');

function assertValidQNamePrefix(prefixName, fail, tok, context = 'prefixed name') {
  if (typeof prefixName === 'string' && prefixName.endsWith('.')) {
    fail(`Invalid ${context}: prefix names cannot end with '.'`, tok);
  }
}

function failInvalidKeywordLikeIdent(fail, tok, name) {
  fail(`invalid_keyword(${name})`, tok);
}

function annotateSourceOffset(obj, offset) {
  if (!obj || typeof offset !== 'number') return obj;
  Object.defineProperty(obj, '__sourceOffset', {
    value: offset,
    enumerable: false,
    writable: false,
    configurable: true,
  });
  return obj;
}

// Keep quick variables that belong to a stored rule apart from the rules
// that read it. A variable also used outside the stored rules in this fact
// still refers to that fact's universal.
function scopeStoredRules(fact, outer, fresh) {
  function isRule(triple) {
    return isLogImplies(triple.p) || isLogImpliedBy(triple.p);
  }
  const shared = new Set();
  function collect(term) {
    if (term instanceof Var) shared.add(term.name);
    else if (term instanceof ListTerm) term.elems.forEach(collect);
    else if (term instanceof GraphTerm) {
      for (const triple of term.triples) {
        if (!isRule(triple)) [triple.s, triple.p, triple.o].forEach(collect);
      }
    }
  }
  [fact.s, fact.p, fact.o].forEach(collect);

  function term(t, locals = null) {
    if (t instanceof Var && locals && outer.has(t.name) && !shared.has(t.name)) {
      if (!locals.has(t.name)) locals.set(t.name, new Var(fresh()));
      return locals.get(t.name);
    }
    if (t instanceof ListTerm) {
      const elems = t.elems.map((item) => term(item, locals));
      return elems.every((item, i) => item === t.elems[i]) ? t : new ListTerm(elems);
    }
    if (!(t instanceof GraphTerm)) return t;
    let bound = locals;
    const triples = t.triples.map((triple) => {
      if (isRule(triple) && bound === null) bound = new Map();
      return rewrite(triple, isRule(triple) ? bound : locals);
    });
    return triples.every((triple, i) => triple === t.triples[i]) ? t : annotateQuotedGraphTerm(new GraphTerm(triples));
  }

  function rewrite(triple, locals) {
    const [s, p, o] = [triple.s, triple.p, triple.o].map((t) => term(t, locals));
    if (s === triple.s && p === triple.p && o === triple.o) return triple;
    return annotateSourceOffset(new Triple(s, p, o), triple.__sourceOffset);
  }
  return rewrite(fact, null);
}

class Parser {
  constructor(tokens, options = {}) {
    this.toks = tokens;
    this.pos = 0;
    this.prefixes = PrefixEnv.newDefault();
    this.blankCounter = 0;
    this.sourceBlankLabels = null;
    // Helper triples that must be emitted *before* the triple that consumes them.
    // Used primarily for N3 path expansion (e.g. :a!:p :q :b .).
    this.pendingTriples = [];

    // Helper triples that should be emitted *after* the triple that references
    // the described term (used for [...] blank-node / IRI property lists). This
    // makes derived output read naturally, e.g. ':s :p _:b.' preceding
    // '_:b :q :r.'
    this.pendingTriplesAfter = [];
    this.trackSourceOffsets = !!(options && options.sourceOffsets);
  }

  peek() {
    return this.toks[this.pos];
  }

  next() {
    const tok = this.toks[this.pos];
    this.pos += 1;
    return tok;
  }

  annotateSourceOffset(obj, offset) {
    return this.trackSourceOffsets ? annotateSourceOffset(obj, offset) : obj;
  }

  fail(message, tok = this.peek()) {
    const off = tok && typeof tok.offset === 'number' ? tok.offset : null;
    throw new N3SyntaxError(message, off);
  }

  expectDot() {
    const tok = this.next();
    if (tok.typ !== 'Dot') {
      this.fail(`Expected '.', got ${tok.toString()}`, tok);
    }
  }

  peekAt(offset) {
    return this.toks[this.pos + offset];
  }

  isIdentKeyword(tok, keyword) {
    if (!tok || tok.typ !== 'Ident' || typeof tok.value !== 'string') return false;
    const v = tok.value;
    if (v.length !== keyword.length) return false;
    for (let i = 0; i < keyword.length; i++) {
      const code = v.charCodeAt(i);
      const lower = code >= 65 && code <= 90 ? code + 32 : code;
      if (lower !== keyword.charCodeAt(i)) return false;
    }
    return true;
  }

  canStartSparqlPrefixDirective() {
    const prefixNameTok = this.peekAt(1);
    const iriTok = this.peekAt(2);
    return (
      this.isIdentKeyword(this.peek(), 'prefix') &&
      prefixNameTok &&
      prefixNameTok.typ === 'Ident' &&
      typeof prefixNameTok.value === 'string' &&
      prefixNameTok.value.endsWith(':') &&
      iriTok &&
      (iriTok.typ === 'IriRef' || iriTok.typ === 'Ident')
    );
  }

  canStartSparqlBaseDirective(allowIdentIri = false) {
    const iriTok = this.peekAt(1);
    return (
      this.isIdentKeyword(this.peek(), 'base') &&
      iriTok &&
      (iriTok.typ === 'IriRef' || (allowIdentIri && iriTok.typ === 'Ident'))
    );
  }

  parseDirectiveIfPresent({ allowIdentBaseIri = false } = {}) {
    if (this.peek().typ === 'AtPrefix') {
      this.next();
      this.parsePrefixDirective();
      return true;
    }
    if (this.peek().typ === 'AtBase') {
      this.next();
      this.parseBaseDirective();
      return true;
    }
    if (this.canStartSparqlPrefixDirective()) {
      this.next();
      this.parseSparqlPrefixDirective();
      return true;
    }
    if (this.canStartSparqlBaseDirective(allowIdentBaseIri)) {
      this.next();
      this.parseSparqlBaseDirective();
      return true;
    }
    return false;
  }

  flushPendingTriples(out, { includeBefore = true, includeAfter = true } = {}) {
    if (includeBefore && this.pendingTriples.length > 0) {
      out.push(...this.pendingTriples);
      this.pendingTriples = [];
    }
    if (includeAfter && this.pendingTriplesAfter.length > 0) {
      out.push(...this.pendingTriplesAfter);
      this.pendingTriplesAfter = [];
    }
  }

  parseDocument() {
    const triples = [];
    const forwardRules = [];
    const backwardRules = [];
    const logQueries = [];

    while (this.peek().typ !== 'EOF') {
      if (this.parseDirectiveIfPresent({ allowIdentBaseIri: true })) {
        continue;
      }

      const statementToken = this.peek();
      const statementOffset = statementToken && typeof statementToken.offset === 'number' ? statementToken.offset : null;
      const first = this.parseTerm();
      if (this.peek().typ === 'OpImplies') {
        this.next();
        const second = this.parseTerm();
        this.expectDot();
        forwardRules.push(this.annotateSourceOffset(this.makeRule(first, second, true), statementOffset));
      } else if (this.peek().typ === 'OpImpliedBy') {
        this.next();
        const second = this.parseTerm();
        this.expectDot();
        backwardRules.push(this.annotateSourceOffset(this.makeRule(first, second, false), statementOffset));
      } else {
        let more;

        if (this.peek().typ === 'Dot') {
          // N3 grammar allows: triples ::= subject predicateObjectList?
          // So a bare subject followed by '.' is syntactically valid.
          // If the subject was a path / property-list that generated helper triples,
          // we emit those; otherwise this statement contributes no triples.
          more = [];
          this.flushPendingTriples(more);
          this.next(); // consume '.'
        } else {
          more = this.parsePredicateObjectList(first);
          this.expectDot();
        }

        // normalize explicit log:implies / log:impliedBy at top-level
        for (const tr0 of more) {
          const tr = this.annotateSourceOffset(tr0, statementOffset);
          if (isLogImplies(tr.p) && tr.s instanceof GraphTerm && tr.o instanceof GraphTerm) {
            forwardRules.push(this.annotateSourceOffset(this.makeRule(tr.s, tr.o, true), statementOffset));
          } else if (isLogImpliedBy(tr.p) && tr.s instanceof GraphTerm && tr.o instanceof GraphTerm) {
            backwardRules.push(this.annotateSourceOffset(this.makeRule(tr.s, tr.o, false), statementOffset));
          } else if (isLogQuery(tr.p) && tr.s instanceof GraphTerm && tr.o instanceof GraphTerm) {
            // Output-selection directive: { premise } log:query { conclusion }.
            // When present at top-level, eyeling prints only the instantiated conclusion
            // triples (unique) instead of all newly derived facts.
            logQueries.push(this.annotateSourceOffset(this.makeRule(tr.s, tr.o, true), statementOffset));
          } else {
            triples.push(tr);
          }
        }
      }
    }

    const readers = new Map();
    for (const rule of [...forwardRules, ...backwardRules, ...logQueries]) {
      if (!rule.premise.some(({ p }) => p instanceof Iri && p.value === LOG_NS + 'conclusion')) continue;
      for (const { p, s, o } of rule.premise) {
        const predicate = p instanceof Iri ? p.value : null;
        if (!readers.has(predicate)) readers.set(predicate, [new Set(), new Set()]);
        const [subjects, objects] = readers.get(predicate);
        if (s instanceof Var) subjects.add(s.name);
        if (o instanceof Var) objects.add(o.name);
      }
    }
    if (!readers.size) return [this.prefixes, triples, forwardRules, backwardRules, logQueries];
    const names = new Set(this.toks.filter((token) => token.typ === 'Var').map((token) => token.value));
    let serial = 0;
    const fresh = () => {
      let name;
      do name = `eyeling_q${++serial}`; while (names.has(name));
      return name;
    };
    const couldHoldGraph = (term) => term instanceof GraphTerm || term instanceof ListTerm;
    const scoped = names.size ? triples.map((triple) => {
      if (!couldHoldGraph(triple.s) && !couldHoldGraph(triple.o)) return triple;
      const predicate = triple.p instanceof Iri ? triple.p.value : null;
      const outer = new Set();
      for (const key of new Set([predicate, null])) {
        if (!readers.has(key)) continue;
        const [subjects, objects] = readers.get(key);
        if (couldHoldGraph(triple.s)) for (const name of subjects) outer.add(name);
        if (couldHoldGraph(triple.o)) for (const name of objects) outer.add(name);
      }
      return outer.size ? scopeStoredRules(triple, outer, fresh) : triple;
    }) : triples;
    return [this.prefixes, scoped, forwardRules, backwardRules, logQueries];
  }

  parsePrefixDirective() {
    const tok = this.next();
    if (tok.typ !== 'Ident') {
      this.fail(`Expected prefix name, got ${tok.toString()}`, tok);
    }
    const pref = tok.value || '';
    if (!pref.endsWith(':')) {
      this.fail("Invalid @prefix directive: prefix name must end with ':'", tok);
    }
    const prefName = pref.endsWith(':') ? pref.slice(0, -1) : pref;
    assertValidQNamePrefix(prefName, this.fail.bind(this), tok, '@prefix directive');

    if (this.peek().typ === 'Dot') {
      this.next();
      if (!Object.prototype.hasOwnProperty.call(this.prefixes.map, prefName)) {
        this.prefixes.set(prefName, '');
      }
      return;
    }

    const tok2 = this.next();
    let iri;
    if (tok2.typ === 'IriRef') {
      iri = resolveIriRef(tok2.value || '', this.prefixes.baseIri || '');
    } else if (tok2.typ === 'Ident') {
      const qn = tok2.value || '';
      if (!qn.includes(':')) failInvalidKeywordLikeIdent(this.fail.bind(this), tok2, qn);
      assertValidQNamePrefix(qn.slice(0, qn.indexOf(':')), this.fail.bind(this), tok2, '@prefix directive IRI');
      iri = this.prefixes.expandQName(qn);
    } else {
      this.fail(`Expected IRI after @prefix, got ${tok2.toString()}`, tok2);
    }
    this.expectDot();
    this.prefixes.set(prefName, iri);
  }

  parseBaseDirective() {
    const tok = this.next();
    let iri;
    if (tok.typ === 'IriRef') {
      iri = resolveIriRef(tok.value || '', this.prefixes.baseIri || '');
    } else if (tok.typ === 'Ident') {
      const qn = tok.value || '';
      if (!qn.includes(':')) failInvalidKeywordLikeIdent(this.fail.bind(this), tok, qn);
      assertValidQNamePrefix(qn.slice(0, qn.indexOf(':')), this.fail.bind(this), tok, '@base directive IRI');
      iri = this.prefixes.expandQName(qn);
    } else {
      this.fail(`Expected IRI after @base, got ${tok.toString()}`, tok);
    }
    this.expectDot();
    this.prefixes.setBase(iri);
  }

  parseSparqlPrefixDirective() {
    // SPARQL/Turtle-style PREFIX directive: PREFIX pfx: <iri>  (no trailing '.')
    const tok = this.next();
    if (tok.typ !== 'Ident') {
      this.fail(`Expected prefix name after PREFIX, got ${tok.toString()}`, tok);
    }
    const pref = tok.value || '';
    if (!pref.endsWith(':')) {
      this.fail("Invalid PREFIX directive: prefix name must end with ':'", tok);
    }
    const prefName = pref.endsWith(':') ? pref.slice(0, -1) : pref;
    assertValidQNamePrefix(prefName, this.fail.bind(this), tok, 'PREFIX directive');

    const tok2 = this.next();
    let iri;
    if (tok2.typ === 'IriRef') {
      iri = resolveIriRef(tok2.value || '', this.prefixes.baseIri || '');
    } else if (tok2.typ === 'Ident') {
      const qn = tok2.value || '';
      if (!qn.includes(':')) failInvalidKeywordLikeIdent(this.fail.bind(this), tok2, qn);
      assertValidQNamePrefix(qn.slice(0, qn.indexOf(':')), this.fail.bind(this), tok2, '@prefix directive IRI');
      iri = this.prefixes.expandQName(qn);
    } else {
      this.fail(`Expected IRI after PREFIX, got ${tok2.toString()}`, tok2);
    }

    // N3/Turtle: PREFIX directives do not have a trailing '.', but accept it permissively.
    if (this.peek().typ === 'Dot') this.next();

    this.prefixes.set(prefName, iri);
  }

  parseSparqlBaseDirective() {
    // SPARQL/Turtle-style BASE directive: BASE <iri>  (no trailing '.')
    const tok = this.next();
    let iri;
    if (tok.typ === 'IriRef') {
      iri = resolveIriRef(tok.value || '', this.prefixes.baseIri || '');
    } else if (tok.typ === 'Ident') {
      const qn = tok.value || '';
      if (!qn.includes(':')) failInvalidKeywordLikeIdent(this.fail.bind(this), tok, qn);
      assertValidQNamePrefix(qn.slice(0, qn.indexOf(':')), this.fail.bind(this), tok, 'BASE directive IRI');
      iri = this.prefixes.expandQName(qn);
    } else {
      this.fail(`Expected IRI after BASE, got ${tok.toString()}`, tok);
    }

    // N3/Turtle: BASE directives do not have a trailing '.', but accept it permissively.
    if (this.peek().typ === 'Dot') this.next();

    this.prefixes.setBase(iri);
  }

  freshPathBlank() {
    // Source labels can occur after the path that introduces a blank node.
    if (this.sourceBlankLabels === null) {
      this.sourceBlankLabels = new Set();
      for (const tok of this.toks) {
        if (tok.typ === 'Ident' && tok.value.startsWith('_:')) this.sourceBlankLabels.add(tok.value);
      }
    }

    let label;
    do {
      label = `_:b${++this.blankCounter}`;
    } while (this.sourceBlankLabels.has(label));
    return new Blank(label, 'unlabeled');
  }

  parseTerm() {
    let t = this.parsePathItem();

    while (this.peek().typ === 'OpPathFwd' || this.peek().typ === 'OpPathRev') {
      const dir = this.next().typ; // OpPathFwd | OpPathRev
      const pred = this.parsePathItem();

      const bn = this.freshPathBlank();

      this.pendingTriples.push(dir === 'OpPathFwd' ? new Triple(t, pred, bn) : new Triple(bn, pred, t));

      t = bn;
    }

    return t;
  }

  parsePathItem() {
    const tok = this.next();
    const typ = tok.typ;
    const val = tok.value;

    if (typ === 'Equals') {
      return internIri(OWL_NS + 'sameAs');
    }

    if (typ === 'IriRef') {
      const base = this.prefixes.baseIri || '';
      return internIri(resolveIriRef(val || '', base));
    }
    if (typ === 'Ident') {
      const name = val || '';
      if (name === 'a') {
        return internIri(RDF_NS + 'type');
      }
      const sep = name.indexOf(':');
      if (sep === 1 && name.charCodeAt(0) === 95) {
        return new Blank(name);
      }
      if (sep >= 0) {
        const prefixName = name.slice(0, sep);
        assertValidQNamePrefix(prefixName, this.fail.bind(this), tok);
        const base = this.prefixes.map[prefixName] || '';
        return internIri(base ? base + name.slice(sep + 1) : name);
      }
      failInvalidKeywordLikeIdent(this.fail.bind(this), tok, name);
    }

    if (typ === 'Literal') {
      let s = val || '';

      // Optional language tag: "..."@en, per N3 LANGTAG production.
      if (this.peek().typ === 'LangTag') {
        // Only quoted string literals can carry a language tag.
        if (!(s.startsWith('"') && s.endsWith('"'))) {
          this.fail('Language tag is only allowed on quoted string literals', this.peek());
        }
        const langTok = this.next();
        const lang = langTok.value || '';
        s = `${s}@${lang}`;

        // N3/Turtle: language tags and datatypes are mutually exclusive.
        if (this.peek().typ === 'HatHat') {
          this.fail('A literal cannot have both a language tag (@...) and a datatype (^^...)', this.peek());
        }
      }

      if (this.peek().typ === 'HatHat') {
        this.next();
        const dtTok = this.next();
        let dtIri;
        if (dtTok.typ === 'IriRef') {
          dtIri = dtTok.value || '';
        } else if (dtTok.typ === 'Ident') {
          const qn = dtTok.value || '';
          if (!qn.includes(':')) failInvalidKeywordLikeIdent(this.fail.bind(this), dtTok, qn);
          assertValidQNamePrefix(qn.slice(0, qn.indexOf(':')), this.fail.bind(this), dtTok, 'datatype prefixed name');
          dtIri = this.prefixes.expandQName(qn);
        } else {
          this.fail(`Expected datatype after ^^, got ${dtTok.toString()}`, dtTok);
        }
        s = `${s}^^<${dtIri}>`;
      }
      return internLiteral(s);
    }

    if (typ === 'Var') return new Var(val || '');
    if (typ === 'LParen') return this.parseList();
    if (typ === 'LBracket') return this.parseBlank();
    if (typ === 'LBrace') return this.parseGraph();

    this.fail(`Unexpected term token: ${tok.toString()}`, tok);
  }

  parseList() {
    const elems = [];
    while (this.peek().typ !== 'RParen') {
      elems.push(this.parseTerm());
    }
    this.next(); // consume ')'
    return new ListTerm(elems);
  }

  parseBlank() {
    // [] or [ ... ] property list
    if (this.peek().typ === 'RBracket') {
      this.next();
      this.blankCounter += 1;
      return new Blank(`_:b${this.blankCounter}`, 'unlabeled');
    }

    // IRI property list: [ id <IRI> predicateObjectList? ]
    // Lets you embed descriptions of an IRI directly in object position.
    if (this.peek().typ === 'Ident' && (this.peek().value || '') === 'id') {
      const iriTok = this.next(); // consume 'id'
      const iriTerm = this.parseTerm();

      // N3 note: 'id' form is not meant to be used with blank node identifiers.
      if (iriTerm instanceof Blank && iriTerm.label.startsWith('_:')) {
        this.fail("Cannot use 'id' keyword with a blank node identifier inside [...]", iriTok);
      }

      // Optional ';' right after the id IRI (tolerated).
      if (this.peek().typ === 'Semicolon') this.next();

      // Empty IRI property list: [ id :iri ]
      if (this.peek().typ === 'RBracket') {
        this.next();
        return iriTerm;
      }

      const localTriples = this.parsePropertyListTriples(iriTerm, 'RBracket', 'IRI property list');

      // Defer the embedded description until after the triple that references the IRI.
      if (localTriples.length) this.pendingTriplesAfter.push(...localTriples);
      return iriTerm;
    }

    // [ predicateObjectList ]
    this.blankCounter += 1;
    const id = `_:b${this.blankCounter}`;
    const subj = new Blank(id, 'unlabeled');
    const localTriples = this.parsePropertyListTriples(subj, 'RBracket', 'blank node property list');

    // Defer the blank-node description until after the triple that references it.
    if (localTriples.length) this.pendingTriplesAfter.push(...localTriples);
    return new Blank(id, 'unlabeled');
  }

  parsePropertyVerb() {
    let pred;
    let invert = false;

    if (this.peek().typ === 'Ident' && (this.peek().value || '') === 'a') {
      this.next();
      pred = internIri(RDF_NS + 'type');
    } else if (this.peek().typ === 'Ident' && (this.peek().value || '') === 'has') {
      // N3 syntactic sugar is also valid in predicate-object lists,
      // including blank node property lists: [ has :p :o ] means _:b :p :o.
      this.next();
      pred = this.parseTerm();
    } else if (this.peek().typ === 'Ident' && (this.peek().value || '') === 'is') {
      // N3 syntactic sugar: [ is :p of :s ] means :s :p _:b.
      this.next();
      pred = this.parseTerm();
      if (!(this.peek().typ === 'Ident' && (this.peek().value || '') === 'of')) {
        this.fail(`Expected 'of' after 'is <expr>', got ${this.peek().toString()}`);
      }
      this.next();
      invert = true;
    } else if (this.peek().typ === 'OpPredInvert') {
      this.next();
      pred = this.parseTerm();
      invert = true;
    } else {
      pred = this.parseTerm();
    }

    return { pred, invert };
  }

  parsePropertyListTriples(subject, closingTyp, contextLabel) {
    const localTriples = [];

    while (true) {
      const { pred, invert } = this.parsePropertyVerb();

      // If a pathological predicate term produced post-triples, don't let them leak.
      this.flushPendingTriples(localTriples, { includeBefore: false, includeAfter: true });

      const objs = [];
      const readObj = () => {
        const term = this.parseTerm();
        const postTriples = this.pendingTriplesAfter;
        this.pendingTriplesAfter = [];
        objs.push({ term, postTriples });
      };

      readObj();
      while (this.peek().typ === 'Comma') {
        this.next();
        readObj();
      }

      for (const { term: o, postTriples } of objs) {
        // Path helper triples must come before the triple that consumes the path result.
        this.flushPendingTriples(localTriples, { includeBefore: true, includeAfter: false });
        localTriples.push(invert ? new Triple(o, pred, subject) : new Triple(subject, pred, o));
        if (postTriples && postTriples.length) localTriples.push(...postTriples);
      }

      if (this.peek().typ === 'Semicolon') {
        while (this.peek().typ === 'Semicolon') this.next();
        if (this.peek().typ === closingTyp) break;
        continue;
      }
      break;
    }

    if (this.peek().typ !== closingTyp) {
      this.fail(`Expected ']' at end of ${contextLabel}, got ${this.peek().toString()}`);
    }
    this.next();

    return localTriples;
  }

  parseGraph() {
    const triples = [];
    while (this.peek().typ !== 'RBrace') {
      // N3 allows @prefix/@base and SPARQL-style PREFIX/BASE directives anywhere
      // outside of a triple. This includes inside quoted graph terms.
      // These directives affect parsing (prefix/base resolution) but do not emit triples.
      if (this.parseDirectiveIfPresent()) {
        continue;
      }

      const left = this.parseTerm();
      if (this.peek().typ === 'OpImplies') {
        this.next();
        const right = this.parseTerm();
        const pred = internIri(LOG_NS + 'implies');
        triples.push(new Triple(left, pred, right));
        if (this.peek().typ === 'Dot') this.next();
        else if (this.peek().typ === 'RBrace') {
          // ok
        } else {
          this.fail(`Expected '.' or '}', got ${this.peek().toString()}`);
        }
      } else if (this.peek().typ === 'OpImpliedBy') {
        this.next();
        const right = this.parseTerm();
        const pred = internIri(LOG_NS + 'impliedBy');
        triples.push(new Triple(left, pred, right));
        if (this.peek().typ === 'Dot') this.next();
        else if (this.peek().typ === 'RBrace') {
          // ok
        } else {
          this.fail(`Expected '.' or '}', got ${this.peek().toString()}`);
        }
      } else {
        // N3 grammar allows: triples ::= subject predicateObjectList?
        // So a bare subject (optionally producing helper triples) is allowed inside formulas as well.
        if (this.peek().typ === 'Dot' || this.peek().typ === 'RBrace') {
          this.flushPendingTriples(triples);
          if (this.peek().typ === 'Dot') this.next();
          continue;
        }

        triples.push(...this.parsePredicateObjectList(left));
        if (this.peek().typ === 'Dot') this.next();
        else if (this.peek().typ === 'RBrace') {
          // ok
        } else {
          this.fail(`Expected '.' or '}', got ${this.peek().toString()}`);
        }
      }
    }
    this.next(); // consume '}'
    return annotateQuotedGraphTerm(new GraphTerm(triples));
  }

  parseStatementVerb() {
    let verb;
    let invert = false;

    if (this.peek().typ === 'Ident' && (this.peek().value || '') === 'a') {
      this.next();
      verb = internIri(RDF_NS + 'type');
    } else if (this.peek().typ === 'Ident' && (this.peek().value || '') === 'has') {
      // N3 syntactic sugar: "S has P O." means "S P O."
      this.next();
      verb = this.parseTerm();
    } else if (this.peek().typ === 'Ident' && (this.peek().value || '') === 'is') {
      // N3 syntactic sugar: "S is P of O." means "O P S." (inverse; equivalent to "<-")
      this.next();
      verb = this.parseTerm();
      if (!(this.peek().typ === 'Ident' && (this.peek().value || '') === 'of')) {
        this.fail(`Expected 'of' after 'is <expr>', got ${this.peek().toString()}`);
      }
      this.next();
      invert = true;
    } else if (this.peek().typ === 'OpPredInvert') {
      this.next();
      verb = this.parseTerm();
      invert = true;
    } else {
      verb = this.parseTerm();
    }

    return { verb, invert };
  }

  parsePredicateObjectList(subject) {
    const out = [];

    // If the SUBJECT was a path or property-list, emit its helper triples first.
    this.flushPendingTriples(out);

    while (true) {
      const { verb, invert } = this.parseStatementVerb();

      while (true) {
        const o = this.parseTerm();
        const postTriples = this.pendingTriplesAfter;
        this.pendingTriplesAfter = [];

        // If VERB or OBJECT contained paths, their helper triples must come
        // before the triple that consumes the path result (Easter depends on this).
        this.flushPendingTriples(out);

        out.push(new Triple(invert ? o : subject, verb, invert ? subject : o));
        if (postTriples.length) out.push(...postTriples);

        if (this.peek().typ !== 'Comma') break;
        this.next();
      }

      if (this.peek().typ === 'Semicolon') {
        while (this.peek().typ === 'Semicolon') this.next();
        if (this.peek().typ === 'Dot') break;
        continue;
      }
      break;
    }

    return out;
  }

  makeRule(left, right, isForward) {
    let premiseTerm, conclTerm;

    if (isForward) {
      premiseTerm = left;
      conclTerm = right;
    } else {
      premiseTerm = right;
      conclTerm = left;
    }

    let isFuse = false;
    if (isForward) {
      if (conclTerm instanceof Literal && conclTerm.value === 'false') {
        isFuse = true;
      }
    }

    let rawPremise;
    if (premiseTerm instanceof GraphTerm) {
      rawPremise = premiseTerm.triples;
    } else if (premiseTerm instanceof Literal && premiseTerm.value === 'true') {
      rawPremise = [];
    } else {
      rawPremise = [];
    }

    // In standard N3, the right-hand side of a rule is a formula term.
    // Eyeling primarily supports an explicit quoted formula `{ ... }` (GraphTerm)
    // or the special literals true/false.
    //
    // However, some programs use a *variable* in rule head position to mean:
    // "prove the body, bind ?C to a quoted formula, and then assert that formula".
    // Example:
    //   { :a :b ?C } => ?C.
    //
    // To support this, we allow a forward rule to carry a dynamic head term.
    // The engine will resolve it per-solution and, if it becomes a GraphTerm,
    // will emit its triples as the instantiated head.
    let rawConclusion;
    let dynamicConclusionTerm = null;
    if (conclTerm instanceof GraphTerm) {
      rawConclusion = conclTerm.triples;
    } else if (conclTerm instanceof Literal && conclTerm.value === 'false') {
      rawConclusion = [];
    } else if (conclTerm instanceof Literal && conclTerm.value === 'true') {
      // `=> true.` is a no-op (empty head)
      rawConclusion = [];
    } else {
      rawConclusion = [];
      // Only forward rules can meaningfully "emit" a dynamic head.
      // Backward rules with dynamic heads are not supported.
      if (isForward && conclTerm) dynamicConclusionTerm = conclTerm;
    }

    // Blank nodes that occur explicitly in the head (conclusion)
    const headBlankLabels = collectBlankLabelsInTriples(rawConclusion);

    const [premise0, conclusion] = liftBlankRuleVars(rawPremise, rawConclusion);

    // Keep premise order as written; the engine may defer some builtins in
    // forward rules when they cannot yet run due to unbound variables.
    const premise = premise0;

    const r = new Rule(premise, conclusion, isForward, isFuse, headBlankLabels);

    if (dynamicConclusionTerm) {
      // Non-enumerable to keep AST output stable unless explicitly requested.
      Object.defineProperty(r, '__dynamicConclusionTerm', {
        value: dynamicConclusionTerm,
        enumerable: false,
        writable: false,
        configurable: true,
      });
    }

    return r;
  }
}

module.exports = { Parser };

  };
  __modules["lib/prelude.js"] = function(require, module, exports){
/**
 * Eyeling Reasoner — prelude
 *
 * Core data model and shared utilities: Term/Triple/Formula types, namespaces,
 * and prefix environment helpers used throughout the project.
 */

'use strict';

// ===========================================================================
// Namespace constants
// ===========================================================================

const RDF_NS = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const RDFS_NS = 'http://www.w3.org/2000/01/rdf-schema#';
const OWL_NS = 'http://www.w3.org/2002/07/owl#';
const XSD_NS = 'http://www.w3.org/2001/XMLSchema#';
const CRYPTO_NS = 'http://www.w3.org/2000/10/swap/crypto#';
const MATH_NS = 'http://www.w3.org/2000/10/swap/math#';
const TIME_NS = 'http://www.w3.org/2000/10/swap/time#';
const LIST_NS = 'http://www.w3.org/2000/10/swap/list#';
const LOG_NS = 'http://www.w3.org/2000/10/swap/log#';
const STRING_NS = 'http://www.w3.org/2000/10/swap/string#';
const DT_NS = 'https://eyereasoner.github.io/eyeling/datatype#';
const SKOLEM_NS = 'https://eyereasoner.github.io/.well-known/genid/';
const RDF_JSON_DT = RDF_NS + 'JSON';

// Private rule-lifting variable prefix used for blank nodes that appear in
// rule-body patterns.  The prefix is intentionally not spellable in N3 input,
// but public extension APIs should present these variables with stable,
// ordinary names and translate them back internally.
const INTERNAL_BLANK_VAR_PREFIX = '\uE000eyeling_b';

function isInternalBlankVarName(name) {
  return typeof name === 'string' && name.startsWith(INTERNAL_BLANK_VAR_PREFIX);
}

function internalBlankVarSuffix(name) {
  if (!isInternalBlankVarName(name)) return '';
  return name.slice(INTERNAL_BLANK_VAR_PREFIX.length);
}

function parseUriReferenceForResolution(uri) {
  // RFC 3986 Appendix B-style component parser, with the scheme tightened to
  // the RFC scheme grammar. Capturing delimiter presence matters: `?` with an
  // empty query is defined, while no `?` means undefined.
  const m = /^(([A-Za-z][A-Za-z0-9+.-]*):)?(\/\/([^/?#]*))?([^?#]*)(\?([^#]*))?(#(.*))?$/u.exec(String(uri));
  if (!m) return null;
  return {
    scheme: m[2] !== undefined ? m[2] : undefined,
    authority: m[4] !== undefined ? m[4] : undefined,
    path: m[5] || '',
    query: m[6] !== undefined ? (m[7] || '') : undefined,
    fragment: m[8] !== undefined ? (m[9] || '') : undefined,
  };
}

function recomposeUriReference(parts) {
  let out = '';
  if (parts.scheme !== undefined) out += `${parts.scheme}:`;
  if (parts.authority !== undefined) out += `//${parts.authority}`;
  out += parts.path || '';
  if (parts.query !== undefined) out += `?${parts.query}`;
  if (parts.fragment !== undefined) out += `#${parts.fragment}`;
  return out;
}

function removeLastPathSegment(path) {
  if (!path) return '';
  const i = path.lastIndexOf('/');
  if (i < 0) return '';
  if (i === 0) return '';
  return path.slice(0, i);
}

function removeDotSegments(path) {
  // RFC 3986 section 5.2.4.  This deliberately avoids WHATWG URL parsing so
  // Eyeling preserves IRI spelling (for example, it does not add a trailing
  // slash to `http://example.org`) while still normalizing `.` and `..` path
  // segments as required by section 5.2.2.
  let input = String(path || '');
  let output = '';

  while (input.length > 0) {
    if (input.startsWith('../')) {
      input = input.slice(3);
    } else if (input.startsWith('./')) {
      input = input.slice(2);
    } else if (input.startsWith('/./')) {
      input = `/${input.slice(3)}`;
    } else if (input === '/.') {
      input = '/';
    } else if (input.startsWith('/../')) {
      input = `/${input.slice(4)}`;
      output = removeLastPathSegment(output);
    } else if (input === '/..') {
      input = '/';
      output = removeLastPathSegment(output);
    } else if (input === '.' || input === '..') {
      input = '';
    } else {
      let segmentEnd;
      if (input[0] === '/') {
        segmentEnd = input.indexOf('/', 1);
      } else {
        segmentEnd = input.indexOf('/');
      }

      if (segmentEnd < 0) {
        output += input;
        input = '';
      } else {
        output += input.slice(0, segmentEnd);
        input = input.slice(segmentEnd);
      }
    }
  }

  return output;
}

function mergePaths(base, refPath) {
  if (base.authority !== undefined && base.path === '') {
    return `/${refPath}`;
  }
  const i = base.path.lastIndexOf('/');
  if (i < 0) return refPath;
  return `${base.path.slice(0, i + 1)}${refPath}`;
}

function resolveIriRef(ref, base) {
  const r = parseUriReferenceForResolution(ref);
  if (!r) return ref;

  const baseParts = base ? parseUriReferenceForResolution(base) : null;

  // Absolute references do not need a base, but RFC 3986 section 5.2.2 still
  // applies remove_dot_segments(R.path) when R.scheme is defined.
  if (r.scheme !== undefined) {
    return recomposeUriReference({
      scheme: r.scheme,
      authority: r.authority,
      path: removeDotSegments(r.path),
      query: r.query,
      fragment: r.fragment,
    });
  }

  // Without a usable base, preserve relative references as written.
  if (!baseParts || baseParts.scheme === undefined) return ref;

  const t = {
    scheme: baseParts.scheme,
    authority: undefined,
    path: '',
    query: undefined,
    fragment: r.fragment,
  };

  if (r.authority !== undefined) {
    t.authority = r.authority;
    t.path = removeDotSegments(r.path);
    t.query = r.query;
  } else if (r.path === '') {
    t.authority = baseParts.authority;
    t.path = baseParts.path;
    t.query = r.query !== undefined ? r.query : baseParts.query;
  } else {
    t.authority = baseParts.authority;
    if (r.path.startsWith('/')) {
      t.path = removeDotSegments(r.path);
    } else {
      t.path = removeDotSegments(mergePaths(baseParts, r.path));
    }
    t.query = r.query;
  }

  return recomposeUriReference(t);
}

// -----------------------------------------------------------------------------
// Literal helpers
// -----------------------------------------------------------------------------

// Hot cache used by literalParts().
const MAX_LITERAL_PARTS_CACHE_LEN = 1024;

const __literalPartsCache = new Map(); // lit string -> [lex, dt]

function quotedLiteralEndIndex(str) {
  if (typeof str !== 'string' || str.length < 2) return -1;

  const quote = str[0];
  if (quote !== '"' && quote !== "'") return -1;

  const delimLen = str.startsWith(quote.repeat(3)) ? 3 : 1;
  const delim = quote.repeat(delimLen);

  let i = delimLen;
  while (i < str.length) {
    // Stored literals may contain escaped quotes, e.g. \"...\"^^xsd:dateTime
    // inside a plain string. Those must not terminate the outer lexical form.
    if (str[i] === '\\') {
      i += 2;
      continue;
    }

    if (delimLen === 1) {
      if (str[i] === quote) return i + 1;
      i += 1;
      continue;
    }

    if (str.startsWith(delim, i)) return i + delimLen;
    i += 1;
  }

  return -1;
}

function literalParts(lit) {
  // Avoid caching extremely large literals (notably huge numeric intermediates)
  // to prevent unbounded memory growth.
  const useCache = typeof lit === 'string' && lit.length <= MAX_LITERAL_PARTS_CACHE_LEN;

  if (useCache) {
    const cached = __literalPartsCache.get(lit);
    if (cached) return cached;
  }

  // Split a literal into lexical form and datatype IRI (if any).
  // Also strip an optional language tag from the lexical form:
  //   "\"hello\"@en"  -> "\"hello\""
  //   "\"hello\"@en^^<...>" is rejected earlier in the parser.
  let lex = lit;
  let dt = null;

  const lexEnd = quotedLiteralEndIndex(lit);
  if (lexEnd > 0 && lit.startsWith('^^', lexEnd)) {
    lex = lit.slice(0, lexEnd);
    dt = lit.slice(lexEnd + 2);
    if (dt.startsWith('<') && dt.endsWith('>')) {
      dt = dt.slice(1, -1);
    }
  }

  // Strip LANGTAG from the lexical form when present.
  const langLexEnd = quotedLiteralEndIndex(lex);
  if (langLexEnd > 0 && lex[0] === '"' && langLexEnd < lex.length && lex[langLexEnd] === '@') {
    const lang = lex.slice(langLexEnd + 1);
    if (/^[A-Za-z]+(?:-[A-Za-z0-9]+)*$/.test(lang)) {
      lex = lex.slice(0, langLexEnd);
    }
  }

  const res = [lex, dt];
  if (useCache) __literalPartsCache.set(lit, res);
  return res;
}

// -----------------------------------------------------------------------------
// Global stable term IDs (performance)
// -----------------------------------------------------------------------------
// A small integer ID is assigned per *value-based* key, and stored on each term
// as non-enumerable property `__tid`. This enables cheaper indexing and
// equality fast-paths than repeated string key construction.

let __nextTid = 1;
const __tidIntern = new Map(); // legacy generic key -> number
const __iriTidIntern = new Map(); // IRI value -> number
const __blankTidIntern = new Map(); // blank label -> number
const __literalTidIntern = new Map(); // normalized literal lexical form -> number

// Avoid storing extremely large literal keys in the global term-id intern map.
// For huge literals we still assign a unique __tid, but we do not intern the key.
const MAX_LITERAL_TID_LEN = 1024;

function __getTidFromMap(map, key) {
  let id = map.get(key);
  if (!id) {
    id = __nextTid++;
    map.set(key, id);
  }
  return id;
}

function __getTid(key) {
  return __getTidFromMap(__tidIntern, key);
}

function __getIriTid(value) {
  return __getTidFromMap(__iriTidIntern, value);
}

function __getBlankTid(label) {
  return __getTidFromMap(__blankTidIntern, label);
}

function __getLiteralTid(norm) {
  return __getTidFromMap(__literalTidIntern, norm);
}

function __isQuotedLexical(lit) {
  if (typeof lit !== 'string') return false;
  if (lit.length >= 6) {
    if (lit.startsWith('"""') && lit.endsWith('"""')) return true;
    if (lit.startsWith("'''") && lit.endsWith("'''")) return true;
  }
  if (lit.length >= 2) {
    const a = lit[0];
    const b = lit[lit.length - 1];
    if ((a === '"' && b === '"') || (a === "'" && b === "'")) return true;
  }
  return false;
}

function __literalHasLangTag(lit) {
  if (typeof lit !== 'string' || !__isQuotedLexical(lit)) return false;
  let end = -1;
  let qlen = 1;
  if (lit.startsWith('"""')) {
    end = lit.lastIndexOf('"""');
    qlen = 3;
  } else if (lit.startsWith("'''")) {
    end = lit.lastIndexOf("'''");
    qlen = 3;
  } else {
    end = lit.lastIndexOf(lit[0]);
    qlen = 1;
  }
  if (end < 0) return false;
  const after = lit.slice(end + qlen);
  if (!after.startsWith('@')) return false;
  const lang = after.slice(1);
  return /^[A-Za-z]+(?:-[A-Za-z0-9]+)*$/.test(lang);
}

function __isPlainStringLiteralValue(lit) {
  if (typeof lit !== 'string') return false;
  if (lit.indexOf('^^') >= 0) return false;
  if (!__isQuotedLexical(lit)) return false;
  return !__literalHasLangTag(lit);
}

function normalizeLiteralForTid(lit) {
  // Canonicalize so that plain string and explicit xsd:string share the same id.
  if (typeof lit !== 'string') return lit;

  // Fast path for the overwhelmingly common lexer output for plain string
  // literals: a canonical JSON-style quoted lexical form with no suffix.
  // This avoids literalParts()/language-tag parsing for large fact tables.
  if (lit.length >= 2 && lit.charCodeAt(0) === 34 && lit.charCodeAt(lit.length - 1) === 34 && lit.indexOf('^^') < 0) {
    return `${lit}^^<${XSD_NS}string>`;
  }

  const [lex, dt] = literalParts(lit);
  if (dt === XSD_NS + 'string') return `${lex}^^<${XSD_NS}string>`;
  if (dt === null && __isPlainStringLiteralValue(lit)) return `${lex}^^<${XSD_NS}string>`;
  return lit;
}

// ===========================================================================
// AST (Abstract Syntax Tree)
// ===========================================================================

class Term {}

class Iri extends Term {
  constructor(value) {
    super();
    this.value = value;
    Object.defineProperty(this, '__tid', {
      value: __getIriTid(value),
      enumerable: false,
    });
  }
}

class Literal extends Term {
  constructor(value) {
    super();
    this.value = value; // raw lexical form, e.g. "foo", 12, true, or "\"1944-08-21\"^^..."
    const norm = normalizeLiteralForTid(value);
    const useIntern = typeof norm === 'string' && norm.length <= MAX_LITERAL_TID_LEN;
    const tid = useIntern ? __getLiteralTid(norm) : __nextTid++;
    Object.defineProperty(this, '__tid', {
      value: tid,
      enumerable: false,
    });
  }
}

class Var extends Term {
  constructor(name) {
    super();
    this.name = name; // without leading '?'
  }
}

class Blank extends Term {
  constructor(label, blankNodeKind = 'labeled') {
    super();
    this.label = label; // _:b1, etc.
    // EYE's log:rawType distinguishes source-labeled blank nodes (_:name)
    // from unlabeled blank nodes introduced by N3 syntax such as [] / [...].
    this.blankNodeKind = blankNodeKind === 'unlabeled' ? 'unlabeled' : 'labeled';
    Object.defineProperty(this, '__tid', {
      value: __getBlankTid(label),
      enumerable: false,
    });
  }
}

class ListTerm extends Term {
  constructor(elems) {
    super();
    this.elems = elems; // Term[]
  }
}

class OpenListTerm extends Term {
  constructor(prefix, tailVar) {
    super();
    this.prefix = prefix; // Term[]
    this.tailVar = tailVar; // string
  }
}

class GraphTerm extends Term {
  constructor(triples) {
    super();
    this.triples = triples; // Triple[]
  }
}

class Triple {
  constructor(s, p, o) {
    this.s = s;
    this.p = p;
    this.o = o;
  }
}

class Rule {
  constructor(premise, conclusion, isForward, isFuse, headBlankLabels) {
    this.premise = premise; // Triple[]
    this.conclusion = conclusion; // Triple[]
    this.isForward = isForward; // boolean
    this.isFuse = isFuse; // boolean
    // Set<string> of blank-node labels that occur explicitly in the rule head
    this.headBlankLabels = headBlankLabels || new Set();
  }
}

class DerivedFact {
  constructor(fact, rule, premises, subst) {
    this.fact = fact; // Triple
    this.rule = rule; // Rule
    this.premises = premises; // Triple[]
    this.subst = subst; // { varName: Term }
  }
}

// ===========================================================================
// Term interning
// ===========================================================================

// Intern IRIs and literals by their raw lexical string.
// This reduces allocations when the same terms repeat and can improve performance.
//
// NOTE: Terms are treated as immutable. Do NOT mutate .value on interned objects.
const __iriIntern = new Map();
const __literalIntern = new Map();

// Do not intern extremely large literal strings (e.g., huge numeric intermediates).
// Interning them creates global strong references that prevent GC.
const MAX_LITERAL_INTERN_LEN = 1024;

/** @param {string} value */
function internIri(value) {
  let t = __iriIntern.get(value);
  if (!t) {
    t = new Iri(value);
    __iriIntern.set(value, t);
  }
  return t;
}

/** @param {string} value */
function internLiteral(value) {
  if (typeof value === 'string' && value.length > MAX_LITERAL_INTERN_LEN) {
    // Skip global interning for huge literals to avoid retaining them forever.
    return new Literal(value);
  }
  let t = __literalIntern.get(value);
  if (!t) {
    t = new Literal(value);
    __literalIntern.set(value, t);
  }
  return t;
}

// ===========================================================================
// Special predicate helpers (kept here because PrefixEnv needs them)
// ===========================================================================

function isRdfTypePred(p) {
  return p instanceof Iri && p.value === RDF_NS + 'type';
}

function isOwlSameAsPred(p) {
  return p instanceof Iri && p.value === OWL_NS + 'sameAs';
}

function isLogImplies(p) {
  return p instanceof Iri && p.value === LOG_NS + 'implies';
}

function isLogImpliedBy(p) {
  return p instanceof Iri && p.value === LOG_NS + 'impliedBy';
}

function isLogQuery(p) {
  return p instanceof Iri && p.value === LOG_NS + 'query';
}

// ===========================================================================
// PREFIX ENVIRONMENT
// ===========================================================================

// Conservative check for whether a candidate local part can be safely serialized as a prefixed name.
// If false, we fall back to <IRI> to guarantee syntactically valid N3/Turtle output.
function isValidQNameLocal(local) {
  if (typeof local !== 'string' || local.length === 0) return false;
  // Disallow characters that would break PN_LOCAL unless escaped (we keep this conservative).
  if (/[#:/?\s]/.test(local)) return false;
  // Allow a safe ASCII subset.
  if (/[^A-Za-z0-9._-]/.test(local)) return false;
  // Avoid edge cases that typically require escaping.
  if (local.endsWith('.')) return false;
  if (/^[.-]/.test(local)) return false;
  return true;
}

class PrefixEnv {
  constructor(map, baseIri) {
    this.map = map || {}; // prefix -> IRI (including "" for @prefix :)
    this.baseIri = baseIri || ''; // base IRI for resolving <relative>
  }

  static newDefault() {
    const m = {};
    m['rdf'] = RDF_NS;
    m['rdfs'] = RDFS_NS;
    m['xsd'] = XSD_NS;
    m['log'] = LOG_NS;
    m['math'] = MATH_NS;
    m['string'] = STRING_NS;
    m['list'] = LIST_NS;
    m['time'] = TIME_NS;
    m['dt'] = DT_NS;
    m['genid'] = SKOLEM_NS;
    m[''] = ''; // empty prefix default namespace
    return new PrefixEnv(m, ''); // base IRI starts empty
  }

  // shrinkIri and prefixesUsedForOutput run once per IRI of output, and both used
  // to rebuild Object.entries(this.map) on every call. These caches hold the
  // entry list and the per-IRI answer instead; every write to the map goes
  // through set(), so invalidating there is enough.
  __invalidatePrefixCaches() {
    this.__entries = null;
    this.__shrinkCache = null;
  }

  __nonEmptyEntries() {
    if (!this.__entries) this.__entries = Object.entries(this.map).filter(([, base]) => !!base);
    return this.__entries;
  }

  set(pref, base) {
    this.map[pref] = base;
    this.__invalidatePrefixCaches();
  }

  setBase(baseIri) {
    this.baseIri = baseIri || '';
  }

  expandQName(q) {
    const sep = typeof q === 'string' ? q.indexOf(':') : -1;
    if (sep >= 0) {
      const p = q.slice(0, sep);
      const local = q.slice(sep + 1);
      const base = this.map[p] || '';
      if (base) return base + local;
      return q;
    }
    return q;
  }

  shrinkIri(iri) {
    if (!this.__shrinkCache) this.__shrinkCache = new Map();
    const cached = this.__shrinkCache.get(iri);
    if (cached !== undefined) return cached;
    const out = this.__shrinkIriUncached(iri);
    this.__shrinkCache.set(iri, out);
    return out;
  }

  __shrinkIriUncached(iri) {
    let best = null; // [prefix, local]
    for (const [p, base] of this.__nonEmptyEntries()) {
      if (iri.startsWith(base)) {
        const local = iri.slice(base.length);
        if (!local) continue;
        // Only emit a QName when the local part is safe to serialize without escaping.
        if (!isValidQNameLocal(local)) continue;
        const cand = [p, local];
        if (best === null || cand[1].length < best[1].length) best = cand;
      }
    }
    if (best === null) return null;
    const [p, local] = best;
    if (p === '') return `:${local}`;
    return `${p}:${local}`;
  }

  prefixesUsedForOutput(triples) {
    const used = new Set();
    const entries = this.__nonEmptyEntries();
    // One accumulator reused across every term, and stop the moment every prefix
    // is accounted for: the answer cannot grow after that.
    const iris = [];
    for (const t of triples) {
      if (used.size === entries.length) break;
      iris.length = 0;
      collectIrisInTerm(t.s, iris);
      if (!isRdfTypePred(t.p)) {
        collectIrisInTerm(t.p, iris);
      }
      collectIrisInTerm(t.o, iris);
      for (const iri of iris) {
        for (const [p, base] of entries) {
          if (iri.startsWith(base)) used.add(p);
        }
      }
    }
    const v = [];
    for (const p of used) {
      if (Object.prototype.hasOwnProperty.call(this.map, p)) v.push([p, this.map[p]]);
    }
    v.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    return v;
  }
}

// out is optional so the old "returns a fresh array" contract still holds, but
// callers in a loop can pass one accumulator instead of allocating per term.
function collectIrisInTerm(t, out = []) {
  if (t instanceof Iri) {
    out.push(t.value);
  } else if (t instanceof Literal) {
    const [, dt] = literalParts(t.value);
    if (dt) out.push(dt); // so rdf/xsd prefixes are emitted when only used in ^^...
  } else if (t instanceof ListTerm) {
    for (const x of t.elems) collectIrisInTerm(x, out);
  } else if (t instanceof OpenListTerm) {
    for (const x of t.prefix) collectIrisInTerm(x, out);
  } else if (t instanceof GraphTerm) {
    for (const tr of t.triples) {
      collectIrisInTerm(tr.s, out);
      collectIrisInTerm(tr.p, out);
      collectIrisInTerm(tr.o, out);
    }
  }
  return out;
}

function collectVarsInTerm(t, acc) {
  if (t instanceof Var) {
    acc.add(t.name);
  } else if (t instanceof ListTerm) {
    for (const x of t.elems) collectVarsInTerm(x, acc);
  } else if (t instanceof OpenListTerm) {
    for (const x of t.prefix) collectVarsInTerm(x, acc);
    acc.add(t.tailVar);
  } else if (t instanceof GraphTerm) {
    for (const tr of t.triples) {
      collectVarsInTerm(tr.s, acc);
      collectVarsInTerm(tr.p, acc);
      collectVarsInTerm(tr.o, acc);
    }
  }
}

function varsInRule(rule) {
  const acc = new Set();
  for (const tr of rule.premise) {
    collectVarsInTerm(tr.s, acc);
    collectVarsInTerm(tr.p, acc);
    collectVarsInTerm(tr.o, acc);
  }
  for (const tr of rule.conclusion) {
    collectVarsInTerm(tr.s, acc);
    collectVarsInTerm(tr.p, acc);
    collectVarsInTerm(tr.o, acc);
  }
  return acc;
}

function collectBlankLabelsInTerm(t, acc) {
  if (t instanceof Blank) {
    acc.add(t.label);
  } else if (t instanceof ListTerm) {
    for (const x of t.elems) collectBlankLabelsInTerm(x, acc);
  } else if (t instanceof OpenListTerm) {
    for (const x of t.prefix) collectBlankLabelsInTerm(x, acc);
  } else if (t instanceof GraphTerm) {
    for (const tr of t.triples) {
      collectBlankLabelsInTerm(tr.s, acc);
      collectBlankLabelsInTerm(tr.p, acc);
      collectBlankLabelsInTerm(tr.o, acc);
    }
  }
}

function collectBlankLabelsInTriples(triples) {
  const acc = new Set();
  for (const tr of triples) {
    collectBlankLabelsInTerm(tr.s, acc);
    collectBlankLabelsInTerm(tr.p, acc);
    collectBlankLabelsInTerm(tr.o, acc);
  }
  return acc;
}

function annotateQuotedGraphTerm(graph) {
  if (!(graph instanceof GraphTerm)) return graph;
  const labels = collectBlankLabelsInTriples(graph.triples);
  Object.defineProperty(graph, '__quotedLocalBlankLabels', {
    value: labels,
    enumerable: false,
    writable: true,
    configurable: true,
  });
  return graph;
}

function copyQuotedGraphMetadata(src, dst) {
  if (!(src instanceof GraphTerm) || !(dst instanceof GraphTerm)) return dst;
  if (!Object.prototype.hasOwnProperty.call(src, '__quotedLocalBlankLabels')) return dst;

  const labels = src.__quotedLocalBlankLabels;
  Object.defineProperty(dst, '__quotedLocalBlankLabels', {
    value: labels instanceof Set ? new Set(labels) : labels,
    enumerable: false,
    writable: true,
    configurable: true,
  });
  return dst;
}

module.exports = {
  RDF_NS,
  RDFS_NS,
  OWL_NS,
  XSD_NS,
  CRYPTO_NS,
  MATH_NS,
  TIME_NS,
  LIST_NS,
  LOG_NS,
  STRING_NS,
  DT_NS,
  SKOLEM_NS,
  RDF_JSON_DT,
  INTERNAL_BLANK_VAR_PREFIX,
  isInternalBlankVarName,
  internalBlankVarSuffix,
  resolveIriRef,
  literalParts,
  normalizeLiteralForTid,
  MAX_LITERAL_TID_LEN,
  Term,
  Iri,
  Literal,
  Var,
  Blank,
  ListTerm,
  OpenListTerm,
  GraphTerm,
  Triple,
  Rule,
  DerivedFact,
  internIri,
  internLiteral,
  isRdfTypePred,
  isOwlSameAsPred,
  isLogImplies,
  isLogImpliedBy,
  isLogQuery,
  PrefixEnv,
  collectIrisInTerm,
  varsInRule,
  collectBlankLabelsInTriples,
  annotateQuotedGraphTerm,
  copyQuotedGraphMetadata,
};

  };
  __modules["lib/printing.js"] = function(require, module, exports){
/**
 * Eyeling Reasoner — printing
 *
 * Pretty-printing / serialization helpers for terms, triples, and formulas.
 * Used by the CLI, playground, and explanations.
 */

'use strict';

const {
  XSD_NS,
  Iri,
  Literal,
  Var,
  Blank,
  ListTerm,
  OpenListTerm,
  GraphTerm,
  literalParts,
  isRdfTypePred,
  isOwlSameAsPred,
  isLogImplies,
  isLogImpliedBy,
  isInternalBlankVarName,
  internalBlankVarSuffix,
  LOG_NS,
} = require('./prelude');

function stripQuotes(lex) {
  if (typeof lex !== 'string') return lex;
  // Handle both short ('...' / "...") and long ('''...''' / """...""") forms.
  if (lex.length >= 6) {
    if (lex.startsWith('"""') && lex.endsWith('"""')) return lex.slice(3, -3);
    if (lex.startsWith("'''") && lex.endsWith("'''")) return lex.slice(3, -3);
  }
  if (lex.length >= 2) {
    const a = lex[0];
    const b = lex[lex.length - 1];
    if ((a === '"' && b === '"') || (a === "'" && b === "'")) return lex.slice(1, -1);
  }
  return lex;
}

// A variable the engine minted for a blank node carries a private-use
// character in its name so it cannot collide with one a user wrote. That
// character has no place in output: a document carrying it is not N3 any
// more, and cannot be read back.
function printableVarName(name) {
  return isInternalBlankVarName(name) ? `eyeling_b${internalBlankVarSuffix(name)}` : name;
}

function termToN3(t, pref) {
  if (t instanceof Iri) {
    const i = t.value;
    const q = pref.shrinkIri(i);
    if (q !== null) return q;
    if (i.startsWith('_:')) return i;
    return `<${i}>`;
  }
  if (t instanceof Literal) {
    const [lex, dt] = literalParts(t.value);

    // Pretty-print xsd:boolean as bare true/false
    if (dt === XSD_NS + 'boolean') {
      const v = stripQuotes(lex);
      if (v === 'true' || v === 'false') return v;
      // optional: normalize 1/0 too
      if (v === '1') return 'true';
      if (v === '0') return 'false';
    }

    if (!dt) return t.value; // keep numbers, booleans, lang-tagged strings, etc.

    // xsd:decimal does not allow exponent notation in its lexical space.
    // Internal numeric evaluation may still carry such literals around; when
    // serializing, normalize only the *printed datatype* to xsd:double so the
    // emitted N3 stays valid without changing internal reasoning behavior.
    const outDt = dt === XSD_NS + 'decimal' && /[eE]/.test(stripQuotes(lex)) ? XSD_NS + 'double' : dt;
    const qdt = pref.shrinkIri(outDt);
    if (qdt !== null) return `${lex}^^${qdt}`; // e.g. ^^rdf:JSON
    return `${lex}^^<${outDt}>`; // fallback
  }
  if (t instanceof Var) return `?${printableVarName(t.name)}`;
  if (t instanceof Blank) return t.label;
  if (t instanceof ListTerm) {
    const inside = t.elems.map((e) => termToN3(e, pref));
    return '(' + inside.join(' ') + ')';
  }
  if (t instanceof OpenListTerm) {
    const inside = t.prefix.map((e) => termToN3(e, pref));
    inside.push('?' + t.tailVar);
    return '(' + inside.join(' ') + ')';
  }
  if (t instanceof GraphTerm) {
    const indent = '    ';
    const indentBlock = (str) =>
      str
        .split(/\r?\n/)
        .map((ln) => (ln.length ? indent + ln : ln))
        .join('\n');

    let s = '{\n';
    for (const tr of t.triples) {
      const block = tripleToN3(tr, pref).trimEnd();
      if (block) s += indentBlock(block) + '\n';
    }
    s += '}';
    return s;
  }
  return JSON.stringify(t);
}

// Query-mode variant: pretty-print blank nodes *inside* graph terms, too.
// This is intentionally used only by prettyPrintQueryTriples (i.e., log:query output
// when proof comments are disabled). It should not affect normal closure/proof output.
function termToN3Query(t, pref) {
  if (t instanceof GraphTerm) {
    const indent = '    ';
    const indentBlock = (str) =>
      str
        .split(/\r?\n/)
        .map((ln) => (ln.length ? indent + ln : ln))
        .join('\n');

    let s = '{\n';
    const inner = prettyPrintQueryTriples(t.triples, pref);
    if (inner.trim().length) s += indentBlock(inner.trimEnd()) + '\n';
    s += '}';
    return s;
  }
  // Everything else delegates to the normal printer.
  return termToN3(t, pref);
}

function tripleToN3(tr, prefixes) {
  // log:implies / log:impliedBy as => / <= syntactic sugar everywhere
  if (isLogImplies(tr.p)) {
    const s = termToN3(tr.s, prefixes);
    const o = termToN3(tr.o, prefixes);
    return `${s} => ${o} .`;
  }

  if (isLogImpliedBy(tr.p)) {
    const s = termToN3(tr.s, prefixes);
    const o = termToN3(tr.o, prefixes);
    return `${s} <= ${o} .`;
  }

  const s = termToN3(tr.s, prefixes);
  const p = isRdfTypePred(tr.p) ? 'a' : isOwlSameAsPred(tr.p) ? '=' : termToN3(tr.p, prefixes);
  const o = termToN3(tr.o, prefixes);

  return `${s} ${p} ${o} .`;
}

// Query-mode variant: uses termToN3Query so graph terms get pretty-printed too.
function tripleToN3Query(tr, prefixes) {
  if (isLogImplies(tr.p)) {
    const s = termToN3Query(tr.s, prefixes);
    const o = termToN3Query(tr.o, prefixes);
    return `${s} => ${o} .`;
  }

  if (isLogImpliedBy(tr.p)) {
    const s = termToN3Query(tr.s, prefixes);
    const o = termToN3Query(tr.o, prefixes);
    return `${s} <= ${o} .`;
  }

  const s = termToN3Query(tr.s, prefixes);
  const p = isRdfTypePred(tr.p) ? 'a' : isOwlSameAsPred(tr.p) ? '=' : termToN3Query(tr.p, prefixes);
  const o = termToN3Query(tr.o, prefixes);
  return `${s} ${p} ${o} .`;
}

// ---------------------------------------------------------------------------
// log:query output pretty-printing (blank node property lists)
// ---------------------------------------------------------------------------

function isBNodeTerm(t) {
  // Blank() terms, or IRI terms that encode a blank node label like "_:b0".
  if (t instanceof Blank) return true;
  if (t instanceof Iri && typeof t.value === 'string' && t.value.startsWith('_:')) return true;
  return false;
}

function termId(t) {
  // Stable-ish key used only for internal maps.
  if (t instanceof Iri) return `I:${t.value}`;
  if (t instanceof Blank) return `B:${t.label}`;
  if (t instanceof Literal) return `L:${t.value}`;
  if (t instanceof Var) return `V:${t.name}`;
  if (t instanceof ListTerm) return `LIST:${t.elems.map(termId).join(' ')}`;
  if (t instanceof OpenListTerm) return `OLIST:${t.prefix.map(termId).join(' ')}|?${t.tailVar}`;
  if (t instanceof GraphTerm)
    return `G:{${t.triples.map((tr) => `${termId(tr.s)} ${termId(tr.p)} ${termId(tr.o)}`).join('|')}}`;
  return `T:${String(t)}`;
}

function predToN3(p, prefixes) {
  return isRdfTypePred(p) ? 'a' : isOwlSameAsPred(p) ? '=' : termToN3(p, prefixes);
}

/**
 * Pretty-print a set of (ground) query-selected triples, collapsing eligible blank node
 * subjects into Turtle-style property lists ("[ ... ] .") and inlining singly-referenced
 * blank node objects as nested "[ ... ]" blocks.
 *
 * Intended for log:query output when proof comments are disabled.
 */
function prettyPrintQueryTriples(triples, prefixes) {
  const indentStep = '  ';

  // Index by subject (only for blank node subjects).
  const bySubj = new Map(); // id -> { term, triples: [] }
  const bnodeRef = new Map(); // bnodeId -> count as object

  for (const tr of triples) {
    // object ref count
    if (isBNodeTerm(tr.o)) {
      const oid = termId(tr.o);
      bnodeRef.set(oid, (bnodeRef.get(oid) || 0) + 1);
    }
    // subject index
    if (isBNodeTerm(tr.s)) {
      const sid = termId(tr.s);
      let rec = bySubj.get(sid);
      if (!rec) {
        rec = { term: tr.s, triples: [] };
        bySubj.set(sid, rec);
      }
      rec.triples.push(tr);
    }
  }

  const inlineable = new Set();
  for (const [bid, n] of bnodeRef.entries()) {
    if (n === 1 && bySubj.has(bid)) inlineable.add(bid);
  }

  const consumedBNodes = new Set();

  function groupByPredicate(bid) {
    const rec = bySubj.get(bid);
    if (!rec) return [];
    const m = new Map();
    for (const tr of rec.triples) {
      const ps = predToN3(tr.p, prefixes);
      let g = m.get(ps);
      if (!g) {
        g = { predStr: ps, objs: [] };
        m.set(ps, g);
      }
      g.objs.push(tr.o);
    }
    const groups = Array.from(m.values());
    groups.sort((a, b) => a.predStr.localeCompare(b.predStr));
    for (const g of groups) {
      g.objs.sort((x, y) => termToN3Query(x, prefixes).localeCompare(termToN3Query(y, prefixes)));
    }
    return groups;
  }

  function renderBNodePredicateObjects(bid, level, visiting) {
    const lines = [];
    const groups = groupByPredicate(bid);
    const indent = indentStep.repeat(level);

    for (let i = 0; i < groups.length; i++) {
      const g = groups[i];
      const isLastPred = i === groups.length - 1;

      // Inline a child blank node only when it's the sole object for that predicate.
      if (g.objs.length === 1 && isBNodeTerm(g.objs[0])) {
        const childId = termId(g.objs[0]);
        const canInline = inlineable.has(childId) && !visiting.has(childId);

        if (canInline) {
          visiting.add(childId);
          consumedBNodes.add(childId);

          lines.push(`${indent}${g.predStr} [`);
          lines.push(...renderBNodePredicateObjects(childId, level + 1, visiting));
          lines.push(`${indent}]${isLastPred ? '' : ' ;'}`);

          visiting.delete(childId);
          continue;
        }
      }

      const objs = g.objs.map((o) => termToN3Query(o, prefixes)).join(', ');
      lines.push(`${indent}${g.predStr} ${objs}${isLastPred ? '' : ' ;'}`);
    }

    return lines;
  }

  function renderRootBNode(bid) {
    const visiting = new Set([bid]);
    const lines = ['['];
    lines.push(...renderBNodePredicateObjects(bid, 1, visiting));
    lines.push('] .');
    return lines.join('\n');
  }

  function renderInlineBNodeObjectTriple(tr, bid) {
    // Render: S P [ ... ] .   (multi-line)
    const s = termToN3Query(tr.s, prefixes);

    // Respect => / <= sugar for log:* if it ever appears here.
    if (isLogImplies(tr.p) || isLogImpliedBy(tr.p)) return tripleToN3Query(tr, prefixes);

    const p = predToN3(tr.p, prefixes);

    const visiting = new Set([bid]);
    const lines = [`${s} ${p} [`];
    lines.push(...renderBNodePredicateObjects(bid, 1, visiting));
    lines.push('] .');
    return lines.join('\n');
  }

  // Root blank nodes: blank node subjects that are never referenced as an object.
  const rootBNodes = [];
  for (const [bid, rec] of bySubj.entries()) {
    const refs = bnodeRef.get(bid) || 0;
    if (refs === 0) rootBNodes.push({ bid, term: rec.term });
  }
  rootBNodes.sort((a, b) => termToN3(a.term, prefixes).localeCompare(termToN3(b.term, prefixes)));

  const blocks = [];
  for (const r of rootBNodes) {
    consumedBNodes.add(r.bid);
    blocks.push(renderRootBNode(r.bid));
  }

  // Remaining triples: keep the traditional one-triple-per-line format.
  const remaining = [];
  for (const tr of triples) {
    const sid = isBNodeTerm(tr.s) ? termId(tr.s) : null;
    // Skip subject-triples for bnodes that will be inlined at their single reference.
    if (sid && (consumedBNodes.has(sid) || inlineable.has(sid))) continue;
    remaining.push(tr);
  }

  // Deterministic order: sort by the fallback single-line serialization.
  remaining.sort((a, b) => tripleToN3Query(a, prefixes).localeCompare(tripleToN3Query(b, prefixes)));

  for (const tr of remaining) {
    // Inline blank node *objects* when the bnode is defined and referenced exactly once.
    if (isBNodeTerm(tr.o)) {
      const oid = termId(tr.o);
      if (inlineable.has(oid) && !consumedBNodes.has(oid)) {
        consumedBNodes.add(oid);
        blocks.push(renderInlineBNodeObjectTriple(tr, oid));
        continue;
      }
    }
    blocks.push(tripleToN3Query(tr, prefixes));
  }

  return blocks.join('\n');
}


// ---------------------------------------------------------------------------
// RDF compatibility output
// ---------------------------------------------------------------------------

function isRdfTripleTermSubject(t) {
  return t instanceof Iri || t instanceof Blank;
}

function isRdfTripleTermPredicate(t) {
  return t instanceof Iri;
}

function isRdfTripleTermObject(t) {
  return t instanceof Iri || t instanceof Blank || t instanceof Literal;
}

function isRdfTripleTermGraph(t) {
  if (!(t instanceof GraphTerm)) return false;
  if (!Array.isArray(t.triples) || t.triples.length !== 1) return false;
  const tr = t.triples[0];
  return isRdfTripleTermSubject(tr.s) && isRdfTripleTermPredicate(tr.p) && isRdfTripleTermObject(tr.o);
}


function isLogNameOfPred(p) {
  return p instanceof Iri && p.value === LOG_NS + 'nameOf';
}

function isRdfNamedGraphLabel(t) {
  return t instanceof Iri || t instanceof Blank;
}

function rdfCompatibleGraphBlock(graph, prefixes) {
  const indent = '    ';
  const indentBlock = (str) =>
    str
      .split(/\r?\n/)
      .map((ln) => (ln.length ? indent + ln : ln))
      .join('\n');

  let s = '{\n';
  for (const inner of graph.triples || []) {
    const block = tripleToRdfCompatible(inner, prefixes).trimEnd();
    if (block) s += indentBlock(block) + '\n';
  }
  s += '}';
  return s;
}

function rdfPredicateToText(p, prefixes) {
  return isRdfTypePred(p) ? 'a' : termToN3(p, prefixes);
}

function termToRdfCompatible(t, pref) {
  if (isRdfTripleTermGraph(t)) {
    const tr = t.triples[0];
    const s = termToN3(tr.s, pref);
    const p = rdfPredicateToText(tr.p, pref);
    const o = termToN3(tr.o, pref);
    return `<<( ${s} ${p} ${o} )>>`;
  }
  return termToN3(t, pref);
}

function tripleToRdfCompatible(tr, prefixes) {
  if (isLogNameOfPred(tr.p) && isRdfNamedGraphLabel(tr.s) && tr.o instanceof GraphTerm) {
    return `${termToN3(tr.s, prefixes)} ${rdfCompatibleGraphBlock(tr.o, prefixes)}`;
  }

  if (isLogImplies(tr.p)) {
    const s = termToRdfCompatible(tr.s, prefixes);
    const o = termToRdfCompatible(tr.o, prefixes);
    return `${s} => ${o} .`;
  }

  if (isLogImpliedBy(tr.p)) {
    const s = termToRdfCompatible(tr.s, prefixes);
    const o = termToRdfCompatible(tr.o, prefixes);
    return `${s} <= ${o} .`;
  }

  const s = termToRdfCompatible(tr.s, prefixes);
  const p = isRdfTypePred(tr.p) ? 'a' : isOwlSameAsPred(tr.p) ? '=' : termToN3(tr.p, prefixes);
  const o = termToRdfCompatible(tr.o, prefixes);
  return `${s} ${p} ${o} .`;
}

function prettyPrintQueryTriplesRdfCompatible(triples, prefixes) {
  return triples.map((tr) => tripleToRdfCompatible(tr, prefixes)).join('\n');
}

function needsRdf12Version(text) {
  return typeof text === 'string' && text.includes('<<(');
}

module.exports = {
  termToN3,
  tripleToN3,
  prettyPrintQueryTriples,
  termToRdfCompatible,
  tripleToRdfCompatible,
  prettyPrintQueryTriplesRdfCompatible,
  needsRdf12Version,
};

  };
  __modules["lib/rdfjs.js"] = function(require, module, exports){
/**
 * Eyeling Reasoner — RDF/JS compatibility helpers
 *
 * A lightweight RDF/JS DataFactory plus adapters between Eyeling's internal
 * N3 term model and RDF/JS terms/quads.
 */

'use strict';

const {
  XSD_NS,
  LOG_NS,
  Literal: InternalLiteral,
  Iri,
  Blank,
  Var,
  ListTerm,
  OpenListTerm,
  GraphTerm,
  Triple,
  Rule,
  PrefixEnv,
  annotateQuotedGraphTerm,
  literalParts,
} = require('./prelude');
const { termToN3, tripleToN3 } = require('./printing');

function isObject(value) {
  return value != null && typeof value === 'object';
}

function isIterable(value) {
  return value != null && typeof value[Symbol.iterator] === 'function';
}

function isAsyncIterable(value) {
  return value != null && typeof value[Symbol.asyncIterator] === 'function';
}

function getTypeTag(value) {
  if (!isObject(value)) return '';
  if (typeof value._type === 'string' && value._type) return value._type;
  if (value.constructor && typeof value.constructor.name === 'string' && value.constructor.name)
    return value.constructor.name;
  return '';
}

function isRdfJsTerm(value) {
  return isObject(value) && typeof value.termType === 'string' && typeof value.value === 'string';
}

function isRdfJsQuad(value) {
  return (
    isObject(value) &&
    value.termType === 'Quad' &&
    isRdfJsTerm(value.subject) &&
    isRdfJsTerm(value.predicate) &&
    isRdfJsTerm(value.object) &&
    isRdfJsTerm(value.graph)
  );
}

function isEyelingPrefixEnvLike(value) {
  if (value instanceof PrefixEnv) return true;
  return isObject(value) && (getTypeTag(value) === 'PrefixEnv' || (isObject(value.map) && 'baseIri' in value));
}

function isEyelingTripleLike(value) {
  if (value instanceof Triple) return true;
  return isObject(value) && (getTypeTag(value) === 'Triple' || ('s' in value && 'p' in value && 'o' in value));
}

function isEyelingRuleLike(value) {
  if (value instanceof Rule) return true;
  return (
    isObject(value) &&
    (getTypeTag(value) === 'Rule' || (Array.isArray(value.premise) && Array.isArray(value.conclusion)))
  );
}

function isEyelingAstBundleLike(value) {
  return (
    Array.isArray(value) &&
    value.length >= 4 &&
    value.length <= 5 &&
    (value[0] == null || isEyelingPrefixEnvLike(value[0])) &&
    Array.isArray(value[1]) &&
    Array.isArray(value[2]) &&
    Array.isArray(value[3])
  );
}

function termEquals(self, other) {
  if (!other || typeof other !== 'object') return false;
  if (self.termType !== other.termType) return false;
  if (self.value !== other.value) return false;

  if (self.termType === 'Literal') {
    return (
      !!self.datatype &&
      typeof self.datatype.equals === 'function' &&
      self.datatype.equals(other.datatype) &&
      self.language === (other.language || '') &&
      (self.direction || '') === (other.direction || '')
    );
  }

  if (self.termType === 'Quad') {
    return (
      self.subject.equals(other.subject) &&
      self.predicate.equals(other.predicate) &&
      self.object.equals(other.object) &&
      self.graph.equals(other.graph)
    );
  }

  return true;
}

class NamedNode {
  constructor(value) {
    this.termType = 'NamedNode';
    this.value = String(value);
  }

  equals(other) {
    return termEquals(this, other);
  }
}

class BlankNode {
  constructor(value) {
    this.termType = 'BlankNode';
    this.value = String(value);
  }

  equals(other) {
    return termEquals(this, other);
  }
}

class Variable {
  constructor(value) {
    this.termType = 'Variable';
    this.value = String(value);
  }

  equals(other) {
    return termEquals(this, other);
  }
}

class DefaultGraph {
  constructor() {
    this.termType = 'DefaultGraph';
    this.value = '';
  }

  equals(other) {
    return termEquals(this, other);
  }
}

class Literal {
  constructor(value, languageOrDatatype) {
    this.termType = 'Literal';
    this.value = String(value);
    this.language = '';
    this.direction = '';
    this.datatype = null;

    if (typeof languageOrDatatype === 'string') {
      this.language = languageOrDatatype;
      this.datatype = new NamedNode('http://www.w3.org/1999/02/22-rdf-syntax-ns#langString');
    } else if (isRdfJsTerm(languageOrDatatype)) {
      this.datatype = languageOrDatatype;
    } else if (languageOrDatatype && typeof languageOrDatatype === 'object') {
      this.language = String(languageOrDatatype.language || '');
      this.direction = languageOrDatatype.direction || '';
      this.datatype = new NamedNode('http://www.w3.org/1999/02/22-rdf-syntax-ns#langString');
    } else {
      this.datatype = new NamedNode(XSD_NS + 'string');
    }
  }

  equals(other) {
    return termEquals(this, other);
  }
}

class Quad {
  constructor(subject, predicate, object, graph) {
    this.termType = 'Quad';
    this.value = '';
    this.subject = subject;
    this.predicate = predicate;
    this.object = object;
    this.graph = graph || new DefaultGraph();
  }

  equals(other) {
    return termEquals(this, other);
  }
}

const defaultGraphSingleton = new DefaultGraph();

const dataFactory = {
  namedNode(value) {
    return new NamedNode(value);
  },
  blankNode(value) {
    return new BlankNode(value == null ? '' : value);
  },
  literal(value, languageOrDatatype) {
    return new Literal(value, languageOrDatatype);
  },
  variable(value) {
    return new Variable(value);
  },
  defaultGraph() {
    return defaultGraphSingleton;
  },
  quad(subject, predicate, object, graph) {
    return new Quad(subject, predicate, object, graph || defaultGraphSingleton);
  },
  fromTerm(original) {
    if (!isRdfJsTerm(original)) throw new TypeError('Expected an RDF/JS term');

    switch (original.termType) {
      case 'NamedNode':
        return new NamedNode(original.value);
      case 'BlankNode':
        return new BlankNode(original.value);
      case 'Literal':
        if (original.language || original.direction) {
          return new Literal(original.value, { language: original.language || '', direction: original.direction || '' });
        }
        return new Literal(original.value, original.datatype ? dataFactory.fromTerm(original.datatype) : undefined);
      case 'Variable':
        return new Variable(original.value);
      case 'DefaultGraph':
        return defaultGraphSingleton;
      case 'Quad':
        return dataFactory.fromQuad(original);
      default:
        throw new TypeError(`Unsupported RDF/JS termType ${JSON.stringify(original.termType)}`);
    }
  },
  fromQuad(original) {
    if (!isRdfJsQuad(original)) throw new TypeError('Expected an RDF/JS Quad');
    return new Quad(
      dataFactory.fromTerm(original.subject),
      dataFactory.fromTerm(original.predicate),
      dataFactory.fromTerm(original.object),
      dataFactory.fromTerm(original.graph),
    );
  },
};

function getDataFactory(factory) {
  return factory && typeof factory.quad === 'function' ? factory : dataFactory;
}

function getLiteralLexicalKind(value) {
  if (typeof value !== 'string' || value.length === 0) return 'typed';
  if (value === 'true' || value === 'false') return 'boolean';
  if (/^[+-]?[0-9]+$/.test(value)) return 'integer';
  if (/^[+-]?(?:[0-9]*\.[0-9]+|[0-9]+\.)$/.test(value)) return 'decimal';
  if (/^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)[eE][+-]?[0-9]+$/.test(value)) return 'double';
  return 'typed';
}

function inferDatatypeForLexical(value) {
  switch (getLiteralLexicalKind(value)) {
    case 'boolean':
      return XSD_NS + 'boolean';
    case 'integer':
      return XSD_NS + 'integer';
    case 'decimal':
      return XSD_NS + 'decimal';
    case 'double':
      return XSD_NS + 'double';
    default:
      return XSD_NS + 'string';
  }
}

function quotedLexicalToValue(lexical) {
  if (typeof lexical !== 'string' || lexical.length < 2 || lexical[0] !== '"' || lexical[lexical.length - 1] !== '"') {
    return lexical;
  }
  try {
    return JSON.parse(lexical);
  } catch {
    return lexical.slice(1, -1);
  }
}

function splitLiteralLexAndLang(value) {
  if (typeof value !== 'string') return { lexical: value, language: '' };
  if (!(value.startsWith('"') && value.length >= 2)) return { lexical: value, language: '' };
  const lastQuote = value.lastIndexOf('"');
  if (lastQuote <= 0 || lastQuote >= value.length - 1 || value[lastQuote + 1] !== '@') {
    return { lexical: value, language: '' };
  }
  const language = value.slice(lastQuote + 2);
  if (!/^[A-Za-z]+(?:-[A-Za-z0-9]+)*(?:--(?:ltr|rtl))?$/.test(language)) {
    return { lexical: value, language: '' };
  }
  return { lexical: value.slice(0, lastQuote + 1), language };
}

function internalLiteralToRdfJs(term, factory) {
  const rdfFactory = getDataFactory(factory);
  // Split the language tag off the raw value first: literalParts() strips it
  // from the lexical form, so it would be gone afterwards.
  const { lexical: lexicalWithMaybeDatatype, language } = splitLiteralLexAndLang(term.value);
  const [lexical, datatypeIri] = language ? [lexicalWithMaybeDatatype, null] : literalParts(term.value);
  const isQuotedLexical =
    typeof lexical === 'string' && lexical.length >= 2 && lexical[0] === '"' && lexical[lexical.length - 1] === '"';
  const value = isQuotedLexical ? quotedLexicalToValue(lexical) : lexical;

  if (language) return rdfFactory.literal(value, language);
  if (datatypeIri) return rdfFactory.literal(value, rdfFactory.namedNode(datatypeIri));
  return rdfFactory.literal(value, rdfFactory.namedNode(inferDatatypeForLexical(lexical)));
}

function unsupportedRdfJsTerm(term, position) {
  const kind = term && term.constructor && term.constructor.name ? term.constructor.name : typeof term;
  const where = position ? ` in ${position}` : '';
  throw new TypeError(`Cannot convert N3-only term ${kind}${where} to RDF/JS`);
}

function internalTermToRdfJs(term, factory, position) {
  const rdfFactory = getDataFactory(factory);
  if (term instanceof Iri) return rdfFactory.namedNode(term.value);
  if (term instanceof Blank) {
    const label = typeof term.label === 'string' && term.label.startsWith('_:') ? term.label.slice(2) : term.label;
    return rdfFactory.blankNode(label);
  }
  if (term instanceof Var) return rdfFactory.variable(term.name);
  if (term instanceof InternalLiteral) return internalLiteralToRdfJs(term, rdfFactory);
  return unsupportedRdfJsTerm(term, position);
}

function internalRdf12TermToRdfJs(term, factory, position) {
  const rdfFactory = getDataFactory(factory);
  if (term instanceof GraphTerm) {
    if (position === 'predicate' || position === 'graph') {
      return unsupportedRdfJsTerm(term, position);
    }
    if (!Array.isArray(term.triples) || term.triples.length !== 1) {
      return unsupportedRdfJsTerm(term, position);
    }
    const triple = term.triples[0];
    return rdfFactory.quad(
      internalRdf12TermToRdfJs(triple.s, rdfFactory, 'subject'),
      internalTermToRdfJs(triple.p, rdfFactory, 'predicate'),
      internalRdf12TermToRdfJs(triple.o, rdfFactory, 'object'),
      rdfFactory.defaultGraph(),
    );
  }
  return internalTermToRdfJs(term, rdfFactory, position);
}

function isDefaultGraphTerm(term) {
  return isRdfJsTerm(term) && term.termType === 'DefaultGraph';
}

function assertDefaultGraphForRdfJsQuadTerm(term, position) {
  if (!isDefaultGraphTerm(term.graph)) {
    throw new TypeError(`RDF/JS Quad terms with named graphs are not supported in ${position}`);
  }
}

function rdfJsGraphNameToInternal(term, position = 'quad.graph') {
  assertSupportedRdfJsTerm(term, position);
  switch (term.termType) {
    case 'NamedNode':
      return new Iri(term.value);
    case 'BlankNode':
      return new Blank(`_:${term.value}`);
    case 'DefaultGraph':
      return null;
    default:
      throw new TypeError(`Invalid RDF graph termType ${term.termType}`);
  }
}

function internalGraphNameToRdfJs(term, factory, position = 'graph') {
  if (term instanceof Iri || term instanceof Blank) return internalTermToRdfJs(term, factory, position);
  return unsupportedRdfJsTerm(term, position);
}

function graphKey(term) {
  return `${term.termType}:${term.value}`;
}

function isInternalLogNameOfTriple(triple) {
  return (
    triple instanceof Triple &&
    (triple.s instanceof Iri || triple.s instanceof Blank) &&
    triple.p instanceof Iri &&
    triple.p.value === LOG_NS + 'nameOf' &&
    triple.o instanceof GraphTerm
  );
}

function assertRdfJsQuadShape(subject, predicate, object, graph) {
  if (!['NamedNode', 'BlankNode', 'Quad'].includes(subject.termType)) {
    throw new TypeError(`Invalid RDF subject termType ${subject.termType}`);
  }
  if (predicate.termType !== 'NamedNode') {
    throw new TypeError(`Invalid RDF predicate termType ${predicate.termType}`);
  }
  if (!['NamedNode', 'BlankNode', 'Literal', 'Quad'].includes(object.termType)) {
    throw new TypeError(`Invalid RDF object termType ${object.termType}`);
  }
  if (!['DefaultGraph', 'NamedNode', 'BlankNode'].includes(graph.termType)) {
    throw new TypeError(`Invalid RDF graph termType ${graph.termType}`);
  }
}

function internalTripleToRdfJsQuadInGraph(triple, graph, factory) {
  const rdfFactory = getDataFactory(factory);
  const subject = internalRdf12TermToRdfJs(triple.s, rdfFactory, 'subject');
  const predicate = internalTermToRdfJs(triple.p, rdfFactory, 'predicate');
  const object = internalRdf12TermToRdfJs(triple.o, rdfFactory, 'object');
  const graphTerm = graph || rdfFactory.defaultGraph();
  assertRdfJsQuadShape(subject, predicate, object, graphTerm);
  return rdfFactory.quad(subject, predicate, object, graphTerm);
}

function internalTripleToRdfJsQuad(triple, factory) {
  const rdfFactory = getDataFactory(factory);
  return rdfFactory.quad(
    internalRdf12TermToRdfJs(triple.s, rdfFactory, 'subject'),
    internalTermToRdfJs(triple.p, rdfFactory, 'predicate'),
    internalRdf12TermToRdfJs(triple.o, rdfFactory, 'object'),
    rdfFactory.defaultGraph(),
  );
}

function internalTripleToRdfJsQuads(triple, factory) {
  const rdfFactory = getDataFactory(factory);
  if (isInternalLogNameOfTriple(triple)) {
    const graph = internalGraphNameToRdfJs(triple.s, rdfFactory, 'graph');
    return (triple.o.triples || []).map((inner) => internalTripleToRdfJsQuadInGraph(inner, graph, rdfFactory));
  }
  return [internalTripleToRdfJsQuad(triple, rdfFactory)];
}

function escapeStringForN3(value) {
  return JSON.stringify(String(value));
}

function assertSupportedRdfJsTerm(term, position) {
  if (!isRdfJsTerm(term)) {
    throw new TypeError(`Expected an RDF/JS term in ${position}`);
  }
}

function rdfJsTermToN3(term, position = 'term') {
  assertSupportedRdfJsTerm(term, position);

  switch (term.termType) {
    case 'NamedNode':
      return `<${term.value}>`;
    case 'BlankNode':
      return `_:${term.value}`;
    case 'Variable':
      return `?${term.value}`;
    case 'DefaultGraph':
      throw new TypeError(`DefaultGraph is not a valid standalone N3 term in ${position}`);
    case 'Literal': {
      const lang = typeof term.language === 'string' ? term.language : '';
      const datatype = term.datatype && term.datatype.termType === 'NamedNode' ? term.datatype.value : null;
      const lexical = escapeStringForN3(term.value);
      if (lang) return `${lexical}@${lang}`;
      if (!datatype || datatype === XSD_NS + 'string') return lexical;
      return `${lexical}^^<${datatype}>`;
    }
    case 'Quad':
      if (String(position).endsWith('.predicate') || position === 'quad.predicate' || position === 'predicate') {
        throw new TypeError(`Quoted triple terms are not valid RDF predicates in ${position}`);
      }
      assertDefaultGraphForRdfJsQuadTerm(term, position);
      return `{ ${rdfJsTermToN3(term.subject, `${position}.subject`)} ${rdfJsTermToN3(
        term.predicate,
        `${position}.predicate`,
      )} ${rdfJsTermToN3(term.object, `${position}.object`)} . }`;
    default:
      throw new TypeError(`Unsupported RDF/JS termType ${JSON.stringify(term.termType)} in ${position}`);
  }
}

function rdfJsTermToInternal(term, position = 'term') {
  assertSupportedRdfJsTerm(term, position);

  switch (term.termType) {
    case 'NamedNode':
      return new Iri(term.value);
    case 'BlankNode':
      return new Blank(`_:${term.value}`);
    case 'Variable':
      return new Var(term.value);
    case 'Literal':
      return new InternalLiteral(rdfJsTermToN3(term, position));
    case 'DefaultGraph':
      throw new TypeError(`DefaultGraph is not a valid standalone N3 term in ${position}`);
    case 'Quad': {
      if (String(position).endsWith('.predicate') || position === 'quad.predicate' || position === 'predicate') {
        throw new TypeError(`Quoted triple terms are not valid RDF predicates in ${position}`);
      }
      assertDefaultGraphForRdfJsQuadTerm(term, position);
      return annotateQuotedGraphTerm(
        new GraphTerm([
          new Triple(
            rdfJsTermToInternal(term.subject, `${position}.subject`),
            rdfJsTermToInternal(term.predicate, `${position}.predicate`),
            rdfJsTermToInternal(term.object, `${position}.object`),
          ),
        ]),
      );
    }
    default:
      throw new TypeError(`Unsupported RDF/JS termType ${JSON.stringify(term.termType)} in ${position}`);
  }
}

function rdfJsQuadToInternalTriple(quad) {
  if (!isRdfJsQuad(quad)) throw new TypeError('Expected an RDF/JS Quad');
  const inner = new Triple(
    rdfJsTermToInternal(quad.subject, 'quad.subject'),
    rdfJsTermToInternal(quad.predicate, 'quad.predicate'),
    rdfJsTermToInternal(quad.object, 'quad.object'),
  );
  const graph = rdfJsGraphNameToInternal(quad.graph, 'quad.graph');
  if (!graph) return inner;
  return new Triple(graph, new Iri(LOG_NS + 'nameOf'), annotateQuotedGraphTerm(new GraphTerm([inner])));
}

function rdfJsQuadsToInternalTriples(quads) {
  const out = [];
  const namedGraphs = new Map();

  for (const quad of quads) {
    if (!isRdfJsQuad(quad)) throw new TypeError('Expected an RDF/JS Quad');
    const inner = new Triple(
      rdfJsTermToInternal(quad.subject, 'quad.subject'),
      rdfJsTermToInternal(quad.predicate, 'quad.predicate'),
      rdfJsTermToInternal(quad.object, 'quad.object'),
    );
    const graph = rdfJsGraphNameToInternal(quad.graph, 'quad.graph');
    if (!graph) {
      out.push(inner);
      continue;
    }

    const key = graphKey(quad.graph);
    let group = namedGraphs.get(key);
    if (!group) {
      group = { graph, triples: [] };
      namedGraphs.set(key, group);
    }
    group.triples.push(inner);
  }

  for (const { graph, triples } of namedGraphs.values()) {
    out.push(new Triple(graph, new Iri(LOG_NS + 'nameOf'), annotateQuotedGraphTerm(new GraphTerm(triples))));
  }

  return out;
}

function rdfJsQuadToN3(quad) {
  if (!isRdfJsQuad(quad)) throw new TypeError('Expected an RDF/JS Quad');
  return tripleToN3(rdfJsQuadToInternalTriple(quad), PrefixEnv.newDefault());
}

function rdfJsQuadsToN3(quads) {
  return rdfJsQuadsToInternalTriples(quads)
    .map((triple) => tripleToN3(triple, PrefixEnv.newDefault()))
    .join('\n');
}

function collectIterableToArray(iterable, label) {
  if (!isIterable(iterable)) throw new TypeError(`${label} must be an iterable of RDF/JS quads`);
  return Array.from(iterable);
}

async function collectAsyncIterableToArray(iterable, label) {
  if (isIterable(iterable)) return Array.from(iterable);
  if (!isAsyncIterable(iterable)) throw new TypeError(`${label} must be an iterable or async iterable of RDF/JS quads`);
  const out = [];
  for await (const item of iterable) out.push(item);
  return out;
}

function pickInputQuadIterable(input) {
  if (!isObject(input)) return null;
  if (input.quads != null) return { value: input.quads, label: 'input.quads' };
  if (input.dataset != null) return { value: input.dataset, label: 'input.dataset' };
  if (input.facts != null) return { value: input.facts, label: 'input.facts' };
  return null;
}

function getRulesText(input) {
  if (!isObject(input)) return '';
  return '';
}

function getFactsText(input) {
  if (!isObject(input)) return '';
  for (const key of ['factsN3', 'n3Facts']) {
    if (typeof input[key] === 'string') return input[key];
  }
  return '';
}

function getPrefixesText(input) {
  if (!isObject(input)) return '';
  for (const key of ['prefixesN3', 'n3Prefixes']) {
    if (typeof input[key] === 'string') return input[key];
  }
  return '';
}

function getN3Text(input) {
  if (!isObject(input)) return '';
  return typeof input.n3 === 'string' ? input.n3 : '';
}

function joinN3Sections(parts) {
  return parts
    .filter((part) => typeof part === 'string' && part.length > 0)
    .map((part) => (part.endsWith('\n') ? part : part + '\n'))
    .join('');
}

function reviveHeadBlankLabels(value) {
  if (value instanceof Set) return new Set(value);
  if (Array.isArray(value)) return new Set(value.map((item) => String(item)));
  return new Set();
}

function reviveEyelingTerm(value) {
  if (value instanceof Iri || value instanceof InternalLiteral || value instanceof Var || value instanceof Blank)
    return value;
  if (value instanceof ListTerm || value instanceof OpenListTerm || value instanceof GraphTerm) return value;

  const tag = getTypeTag(value);

  switch (tag) {
    case 'Iri':
      return new Iri(value.value);
    case 'Literal':
      return new InternalLiteral(value.value);
    case 'Var':
      return new Var(value.name);
    case 'Blank':
      return new Blank(value.label, value.blankNodeKind);
    case 'ListTerm':
      return new ListTerm((value.elems || []).map((item) => reviveEyelingTerm(item)));
    case 'OpenListTerm':
      return new OpenListTerm(
        (value.prefix || []).map((item) => reviveEyelingTerm(item)),
        value.tailVar,
      );
    case 'GraphTerm':
      return new GraphTerm((value.triples || []).map((item) => reviveEyelingTriple(item)));
    default:
      break;
  }

  if (isRdfJsTerm(value)) return rdfJsTermToInternal(value);
  throw new TypeError(`Unsupported Eyeling term object: ${JSON.stringify(tag || value)}`);
}

function reviveEyelingTriple(value) {
  if (value instanceof Triple) return value;
  if (!isEyelingTripleLike(value)) throw new TypeError('Expected an Eyeling Triple-like object');
  return new Triple(reviveEyelingTerm(value.s), reviveEyelingTerm(value.p), reviveEyelingTerm(value.o));
}

function reviveEyelingRule(value) {
  if (value instanceof Rule) return value;
  if (!isEyelingRuleLike(value)) throw new TypeError('Expected an Eyeling Rule-like object');

  const rule = new Rule(
    (value.premise || []).map((item) => reviveEyelingTriple(item)),
    (value.conclusion || []).map((item) => reviveEyelingTriple(item)),
    value.isForward !== false,
    !!value.isFuse,
    reviveHeadBlankLabels(value.headBlankLabels),
  );

  if (value.__dynamicConclusionTerm != null) {
    Object.defineProperty(rule, '__dynamicConclusionTerm', {
      value: reviveEyelingTerm(value.__dynamicConclusionTerm),
      enumerable: false,
      writable: false,
      configurable: true,
    });
  }

  return rule;
}

function revivePrefixEnv(value) {
  if (value instanceof PrefixEnv) return value;
  if (!isEyelingPrefixEnvLike(value)) return PrefixEnv.newDefault();
  return new PrefixEnv({ ...(value.map || {}) }, value.baseIri || '');
}

function reviveRuleArray(value, label) {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new TypeError(`${label} must be an array of Eyeling Rule objects`);
  return value.map((item) => reviveEyelingRule(item));
}

function reviveTripleArray(value, label) {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new TypeError(`${label} must be an array of Eyeling Triple objects`);
  return value.map((item) => reviveEyelingTriple(item));
}

function serializePrefixEnv(prefixes) {
  const pref = revivePrefixEnv(prefixes);
  const out = [];

  if (pref.baseIri) out.push(`@base <${pref.baseIri}> .`);

  for (const [name, iri] of Object.entries(pref.map || {})) {
    if (!iri) continue;
    out.push(`@prefix ${name ? `${name}:` : ':'} <${iri}> .`);
  }

  return out.join('\n');
}

function serializeFormulaTriples(triples, prefixes) {
  if (!Array.isArray(triples) || triples.length === 0) return '{ }';
  return `{
${triples.map((tr) => `  ${tripleToN3(tr, prefixes)}`).join('\n')}
}`;
}

function serializeRuleHead(rule, prefixes) {
  if (rule.isFuse) return 'false';
  if (rule.__dynamicConclusionTerm) return termToN3(rule.__dynamicConclusionTerm, prefixes);
  if (!Array.isArray(rule.conclusion) || rule.conclusion.length === 0) return 'true';
  return serializeFormulaTriples(rule.conclusion, prefixes);
}

function serializeRulePremise(rule, prefixes) {
  if (!Array.isArray(rule.premise) || rule.premise.length === 0) return 'true';
  return serializeFormulaTriples(rule.premise, prefixes);
}

function serializeRule(rule, prefixes) {
  if (rule.isForward === false) {
    const head =
      rule.conclusion && rule.conclusion.length ? serializeFormulaTriples(rule.conclusion, prefixes) : 'true';
    return `${head} <= ${serializeRulePremise(rule, prefixes)} .`;
  }
  return `${serializeRulePremise(rule, prefixes)} => ${serializeRuleHead(rule, prefixes)} .`;
}

function serializeQueryRule(rule, prefixes) {
  return `${serializeRulePremise(rule, prefixes)} log:query ${serializeRuleHead(rule, prefixes)} .`;
}

function serializeEyelingDocument(doc) {
  const prefixes = revivePrefixEnv(doc.prefixes);
  const prefixText = serializePrefixEnv(prefixes);
  const tripleText = (doc.triples || []).map((tr) => tripleToN3(tr, prefixes)).join('\n');
  const fruleText = (doc.frules || []).map((rule) => serializeRule(rule, prefixes)).join('\n');
  const bruleText = (doc.brules || []).map((rule) => serializeRule(rule, prefixes)).join('\n');
  const qruleText = (doc.logQueryRules || []).map((rule) => serializeQueryRule(rule, prefixes)).join('\n');
  return joinN3Sections([prefixText, tripleText, fruleText, bruleText, qruleText]);
}

function parseAstBundle(bundle) {
  if (!isEyelingAstBundleLike(bundle))
    throw new TypeError('Expected an Eyeling AST bundle [prefixes, triples, forwardRules, backwardRules,? queryRules]');
  return {
    prefixes: revivePrefixEnv(bundle[0]),
    triples: reviveTripleArray(bundle[1], 'ast[1]'),
    frules: reviveRuleArray(bundle[2], 'ast[2]'),
    brules: reviveRuleArray(bundle[3], 'ast[3]'),
    logQueryRules: reviveRuleArray(bundle[4] || [], 'ast[4]'),
  };
}

function combineDocuments(base, extra) {
  return {
    prefixes: extra.prefixes || base.prefixes,
    triples: base.triples.concat(extra.triples || []),
    frules: base.frules.concat(extra.frules || []),
    brules: base.brules.concat(extra.brules || []),
    logQueryRules: base.logQueryRules.concat(extra.logQueryRules || []),
  };
}

function emptyDocument() {
  return {
    prefixes: PrefixEnv.newDefault(),
    triples: [],
    frules: [],
    brules: [],
    logQueryRules: [],
  };
}

function hasEyelingObjectInput(input) {
  if (isEyelingAstBundleLike(input)) return true;
  if (!isObject(input)) return false;
  if (
    isEyelingAstBundleLike(input.ast) ||
    isEyelingAstBundleLike(input.document) ||
    isEyelingAstBundleLike(input.rules)
  )
    return true;
  if (isEyelingPrefixEnvLike(input.prefixes)) return true;
  if (Array.isArray(input.triples) || Array.isArray(input.forwardRules) || Array.isArray(input.frules)) return true;
  if (Array.isArray(input.backwardRules) || Array.isArray(input.brules)) return true;
  if (Array.isArray(input.queryRules) || Array.isArray(input.logQueryRules) || Array.isArray(input.qrules)) return true;
  if (Array.isArray(input.rules) && input.rules.some((item) => isEyelingRuleLike(item))) return true;
  return false;
}

function parseEyelingDocumentBase(input) {
  if (isEyelingAstBundleLike(input)) return parseAstBundle(input);
  if (!isObject(input)) return null;

  let doc = emptyDocument();
  let found = false;

  const embeddedAst = input.ast || input.document;
  if (isEyelingAstBundleLike(embeddedAst)) {
    doc = combineDocuments(doc, parseAstBundle(embeddedAst));
    found = true;
  }

  if (isEyelingAstBundleLike(input.rules)) {
    doc = combineDocuments(doc, parseAstBundle(input.rules));
    found = true;
  } else if (Array.isArray(input.rules) && input.rules.some((item) => isEyelingRuleLike(item))) {
    doc.frules = doc.frules.concat(reviveRuleArray(input.rules, 'input.rules'));
    found = true;
  }

  if (isEyelingPrefixEnvLike(input.prefixes)) {
    doc.prefixes = revivePrefixEnv(input.prefixes);
    found = true;
  }

  if (Array.isArray(input.triples)) {
    doc.triples = doc.triples.concat(reviveTripleArray(input.triples, 'input.triples'));
    found = true;
  }

  if (Array.isArray(input.forwardRules)) {
    doc.frules = doc.frules.concat(reviveRuleArray(input.forwardRules, 'input.forwardRules'));
    found = true;
  }
  if (Array.isArray(input.frules)) {
    doc.frules = doc.frules.concat(reviveRuleArray(input.frules, 'input.frules'));
    found = true;
  }
  if (Array.isArray(input.backwardRules)) {
    doc.brules = doc.brules.concat(reviveRuleArray(input.backwardRules, 'input.backwardRules'));
    found = true;
  }
  if (Array.isArray(input.brules)) {
    doc.brules = doc.brules.concat(reviveRuleArray(input.brules, 'input.brules'));
    found = true;
  }
  if (Array.isArray(input.queryRules)) {
    doc.logQueryRules = doc.logQueryRules.concat(reviveRuleArray(input.queryRules, 'input.queryRules'));
    found = true;
  }
  if (Array.isArray(input.logQueryRules)) {
    doc.logQueryRules = doc.logQueryRules.concat(reviveRuleArray(input.logQueryRules, 'input.logQueryRules'));
    found = true;
  }
  if (Array.isArray(input.qrules)) {
    doc.logQueryRules = doc.logQueryRules.concat(reviveRuleArray(input.qrules, 'input.qrules'));
    found = true;
  }

  return found ? doc : null;
}

function appendSyncQuadFacts(doc, input) {
  const quadsInfo = pickInputQuadIterable(input);
  if (!quadsInfo) return doc;
  const quads = collectIterableToArray(quadsInfo.value, quadsInfo.label);
  return {
    ...doc,
    triples: doc.triples.concat(rdfJsQuadsToInternalTriples(quads)),
  };
}

async function appendAsyncQuadFacts(doc, input) {
  const quadsInfo = pickInputQuadIterable(input);
  if (!quadsInfo) return doc;
  const quads = await collectAsyncIterableToArray(quadsInfo.value, quadsInfo.label);
  return {
    ...doc,
    triples: doc.triples.concat(rdfJsQuadsToInternalTriples(quads)),
  };
}

function normalizeParsedReasonerInputSync(input) {
  const baseDoc = parseEyelingDocumentBase(input);
  if (!baseDoc) return null;
  return appendSyncQuadFacts(baseDoc, input);
}

async function normalizeParsedReasonerInputAsync(input) {
  const baseDoc = parseEyelingDocumentBase(input);
  if (!baseDoc) return null;
  return appendAsyncQuadFacts(baseDoc, input);
}

function normalizeReasonerInputSync(input) {
  if (typeof input === 'string') return input;
  const parsed = normalizeParsedReasonerInputSync(input);
  const n3Text = getN3Text(input);
  if (parsed) return joinN3Sections([n3Text, serializeEyelingDocument(parsed)]);
  if (!isObject(input)) {
    throw new TypeError(
      'Reasoner input must be an N3 string, an Eyeling AST/rule object, or an object containing RDF/JS quads plus optional rules',
    );
  }

  const quadsInfo = pickInputQuadIterable(input);
  const rulesText = getRulesText(input);
  const factsText = getFactsText(input);
  const prefixesText = getPrefixesText(input);

  if (!quadsInfo) {
    if (n3Text || rulesText || factsText || prefixesText) return joinN3Sections([prefixesText, n3Text, factsText, rulesText]);
    throw new TypeError('Input object must provide n3 text, Eyeling AST/rule objects, or RDF/JS quads/facts/dataset');
  }

  const quads = collectIterableToArray(quadsInfo.value, quadsInfo.label);
  const quadText = rdfJsQuadsToN3(quads);
  return joinN3Sections([prefixesText, n3Text, factsText, quadText, rulesText]);
}

async function normalizeReasonerInputAsync(input) {
  if (typeof input === 'string') return input;
  const parsed = await normalizeParsedReasonerInputAsync(input);
  const n3Text = getN3Text(input);
  if (parsed) return joinN3Sections([n3Text, serializeEyelingDocument(parsed)]);
  if (!isObject(input)) {
    throw new TypeError(
      'Reasoner input must be an N3 string, an Eyeling AST/rule object, or an object containing RDF/JS quads plus optional rules',
    );
  }

  const quadsInfo = pickInputQuadIterable(input);
  const rulesText = getRulesText(input);
  const factsText = getFactsText(input);
  const prefixesText = getPrefixesText(input);

  if (!quadsInfo) {
    if (n3Text || rulesText || factsText || prefixesText) return joinN3Sections([prefixesText, n3Text, factsText, rulesText]);
    throw new TypeError('Input object must provide n3 text, Eyeling AST/rule objects, or RDF/JS quads/facts/dataset');
  }

  const quads = await collectAsyncIterableToArray(quadsInfo.value, quadsInfo.label);
  const quadText = rdfJsQuadsToN3(quads);
  return joinN3Sections([prefixesText, n3Text, factsText, quadText, rulesText]);
}

module.exports = {
  dataFactory,
  getDataFactory,
  isRdfJsTerm,
  isRdfJsQuad,
  rdfJsTermToN3,
  rdfJsQuadToN3,
  rdfJsQuadToInternalTriple,
  rdfJsQuadsToInternalTriples,
  internalTermToRdfJs,
  internalTripleToRdfJsQuad,
  internalTripleToRdfJsQuads,
  internalTripleToRdfJsQuadInGraph,
  normalizeParsedReasonerInputSync,
  normalizeParsedReasonerInputAsync,
  normalizeReasonerInputSync,
  normalizeReasonerInputAsync,
  hasEyelingObjectInput,
};

  };
  __modules["lib/rules.js"] = function(require, module, exports){
/**
 * Eyeling Reasoner — rules
 *
 * Built-in rule helpers and utilities used by the engine. This is not the
 * inference engine itself, but shared rule-related machinery.
 */

'use strict';

const {
  LOG_NS,
  Iri,
  Var,
  Blank,
  ListTerm,
  OpenListTerm,
  GraphTerm,
  Triple,
  copyQuotedGraphMetadata,
  INTERNAL_BLANK_VAR_PREFIX,
} = require('./prelude');

function liftBlankRuleVars(premise, conclusion) {
  function isLogIncludesLikePredicate(p) {
    return p instanceof Iri && (p.value === LOG_NS + 'includes' || p.value === LOG_NS + 'notIncludes');
  }

  // Map blank labels to stable rule-local variable names.
  // This runs at rule construction time; keep it simple and allocation-light.
  const mapping = Object.create(null);
  let counter = 0;

  // These variables are implementation details used to correlate one blank
  // node across the lifted rule body.  Their names must not be spellable by
  // user input; otherwise a user variable such as ?_b1 can capture the
  // lifted blank node and leak it into the rule head.  The public custom
  // builtin API maps these names back to ordinary-looking ?_bN variables.
  function blankToVar(label) {
    let name = mapping[label];
    if (name === undefined) {
      counter += 1;
      name = `${INTERNAL_BLANK_VAR_PREFIX}${counter}`;
      mapping[label] = name;
    }
    return new Var(name);
  }

  function copyQuotedTerm(t) {
    // Quoted formulas are data terms with their own local blank scope.
    // Copy them structurally so later in-place rewrites cannot mutate shared AST,
    // but do not lift their blank nodes into rule-body variables.
    if (t instanceof ListTerm) return new ListTerm(t.elems.map(copyQuotedTerm));
    if (t instanceof OpenListTerm) return new OpenListTerm(t.prefix.map(copyQuotedTerm), t.tailVar);
    if (t instanceof GraphTerm) {
      const triples = t.triples.map(
        (tr) => new Triple(copyQuotedTerm(tr.s), copyQuotedTerm(tr.p), copyQuotedTerm(tr.o)),
      );
      return copyQuotedGraphMetadata(t, new GraphTerm(triples));
    }
    return t;
  }

  function convertQuotedPatternTerm(t) {
    if (t instanceof Blank) return blankToVar(t.label);
    if (t instanceof ListTerm) return new ListTerm(t.elems.map(convertQuotedPatternTerm));
    if (t instanceof OpenListTerm) return new OpenListTerm(t.prefix.map(convertQuotedPatternTerm), t.tailVar);
    if (t instanceof GraphTerm) {
      const triples = t.triples.map(
        (tr) =>
          new Triple(convertQuotedPatternTerm(tr.s), convertQuotedPatternTerm(tr.p), convertQuotedPatternTerm(tr.o)),
      );
      return copyQuotedGraphMetadata(t, new GraphTerm(triples));
    }
    return t;
  }

  function convertTerm(t, allowDirectQuotedPattern = false) {
    if (t instanceof Blank) return blankToVar(t.label);
    if (t instanceof ListTerm) return new ListTerm(t.elems.map((e) => convertTerm(e, false)));
    if (t instanceof OpenListTerm)
      return new OpenListTerm(
        t.prefix.map((e) => convertTerm(e, false)),
        t.tailVar,
      );
    if (t instanceof GraphTerm) return allowDirectQuotedPattern ? convertQuotedPatternTerm(t) : copyQuotedTerm(t);
    return t;
  }

  const newPremise = premise.map((tr) => {
    // In log:includes / log:notIncludes, quoted formula operands are formulas
    // consumed by the builtin rather than ordinary triple patterns. Keep their
    // local blank nodes as Blank terms so the builtin can treat them as local
    // existentials, and bindings returned from an explicit scope are blank nodes
    // instead of synthetic rule variables.
    const keepFormulaBlanks = isLogIncludesLikePredicate(tr.p);
    return new Triple(
      keepFormulaBlanks && tr.s instanceof GraphTerm ? copyQuotedTerm(tr.s) : convertTerm(tr.s, true),
      convertTerm(tr.p, true),
      keepFormulaBlanks && tr.o instanceof GraphTerm ? copyQuotedTerm(tr.o) : convertTerm(tr.o, true),
    );
  });
  return [newPremise, conclusion];
}

module.exports = {
  liftBlankRuleVars,
};

  };
  __modules["lib/skolem.js"] = function(require, module, exports){
/**
 * Eyeling Reasoner — skolem
 *
 * Deterministic skolemization utilities: stable key generation and skolem term
 * construction used by the engine and parser.
 */

'use strict';

// Deterministic pseudo-UUID from a string key (for log:skolem).
// Not cryptographically strong, but stable and platform-independent.

function deterministicSkolemIdFromKey(key) {
  // Four 32-bit FNV-1a style accumulators with slight variation
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5;
  let h3 = 0x811c9dc5;
  let h4 = 0x811c9dc5;

  for (let i = 0; i < key.length; i++) {
    const c = key.charCodeAt(i);

    h1 ^= c;
    h1 = (h1 * 0x01000193) >>> 0;

    h2 ^= c + 1;
    h2 = (h2 * 0x01000193) >>> 0;

    h3 ^= c + 2;
    h3 = (h3 * 0x01000193) >>> 0;

    h4 ^= c + 3;
    h4 = (h4 * 0x01000193) >>> 0;
  }

  const hex = [h1, h2, h3, h4].map((h) => h.toString(16).padStart(8, '0')).join(''); // 32 hex chars

  // Format like a UUID: 8-4-4-4-12
  return (
    hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16) + '-' + hex.slice(16, 20) + '-' + hex.slice(20)
  );
}

module.exports = {
  deterministicSkolemIdFromKey,
};

  };
  __modules["lib/store.js"] = function(require, module, exports){
/**
 * Eyeling Reasoner — fact stores
 *
 * Optional async fact-store abstraction used by runAsync() and by tests.  The
 * in-memory reasoner remains the default; persistent stores are opt-in.
 */

'use strict';

const {
  Iri,
  Literal,
  Var,
  Blank,
  ListTerm,
  OpenListTerm,
  GraphTerm,
  Triple,
} = require('./prelude');

const KIND_EXPLICIT = 1;
const KIND_INFERRED = 2;

function __dynamicRequire(name) {
  try {
    // Keep this indirect so the browser bundle can include this module without
    // eagerly trying to bundle Node-only or optional Level dependencies.
    const req = typeof require === 'function' ? require : null;
    return req ? req(name) : null;
  } catch {
    return null;
  }
}

function base64url(s) {
  const text = String(s);
  if (typeof Buffer !== 'undefined') return Buffer.from(text, 'utf8').toString('base64url');
  const encoder = globalThis.TextEncoder ? new globalThis.TextEncoder() : null;
  if (!encoder || typeof globalThis.btoa !== 'function') {
    throw new Error('No UTF-8/base64 encoder available for persistent store keys');
  }
  const bytes = encoder.encode(text);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return globalThis.btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function idPart(id) {
  return String(id).padStart(16, '0');
}

function safeStoreName(name) {
  const text = String(name || 'default');
  return encodeURIComponent(text).replace(/%/g, '_');
}

function termToJson(term) {
  if (term instanceof Iri) return ['Iri', term.value];
  if (term instanceof Literal) return ['Literal', term.value];
  if (term instanceof Var) return ['Var', term.name];
  if (term instanceof Blank) return ['Blank', term.label, term.blankNodeKind];
  if (term instanceof ListTerm) return ['ListTerm', term.elems.map(termToJson)];
  if (term instanceof OpenListTerm) return ['OpenListTerm', term.prefix.map(termToJson), term.tailVar];
  if (term instanceof GraphTerm) return ['GraphTerm', term.triples.map(tripleToJson)];

  // RDF/JS terms, for callers that use the store abstraction directly.
  if (term && typeof term === 'object' && typeof term.termType === 'string') {
    switch (term.termType) {
      case 'NamedNode':
        return ['Iri', term.value];
      case 'BlankNode':
        return ['Blank', term.value && term.value.startsWith('_:') ? term.value : `_:${term.value}`];
      case 'Variable':
        return ['Var', term.value];
      case 'Literal': {
        const dt = term.datatype && term.datatype.termType === 'NamedNode' ? term.datatype.value : '';
        const lang = typeof term.language === 'string' ? term.language : '';
        const q = JSON.stringify(String(term.value));
        if (lang) return ['Literal', `${q}@${lang}`];
        if (!dt || dt === 'http://www.w3.org/2001/XMLSchema#string') return ['Literal', q];
        return ['Literal', `${q}^^<${dt}>`];
      }
      case 'Quad':
        return ['GraphTerm', [tripleToJson({ s: term.subject, p: term.predicate, o: term.object })]];
      case 'DefaultGraph':
        return ['DefaultGraph'];
      default:
        break;
    }
  }

  throw new TypeError(`Unsupported fact-store term: ${term && term.constructor ? term.constructor.name : String(term)}`);
}

function termFromJson(json) {
  if (!Array.isArray(json)) throw new TypeError('Invalid serialized term');
  switch (json[0]) {
    case 'Iri':
      return new Iri(json[1]);
    case 'Literal':
      return new Literal(json[1]);
    case 'Var':
      return new Var(json[1]);
    case 'Blank':
      return new Blank(json[1], json[2]);
    case 'ListTerm':
      return new ListTerm((json[1] || []).map(termFromJson));
    case 'OpenListTerm':
      return new OpenListTerm((json[1] || []).map(termFromJson), json[2]);
    case 'GraphTerm':
      return new GraphTerm((json[1] || []).map(tripleFromJson));
    case 'DefaultGraph':
      return new Iri('urn:eyeling:default-graph');
    default:
      throw new TypeError(`Unsupported serialized term type: ${json[0]}`);
  }
}

function tripleToJson(triple) {
  return [termToJson(triple.s || triple.subject), termToJson(triple.p || triple.predicate), termToJson(triple.o || triple.object)];
}

function tripleFromJson(json) {
  return new Triple(termFromJson(json[0]), termFromJson(json[1]), termFromJson(json[2]));
}

function termToStoreKey(term) {
  return JSON.stringify(termToJson(term));
}

function tripleToStoreKey(triple) {
  return JSON.stringify(tripleToJson(triple));
}

function kindMask(kind) {
  if (kind === 'explicit') return KIND_EXPLICIT;
  if (kind === 'inferred') return KIND_INFERRED;
  if (typeof kind === 'number') return kind & (KIND_EXPLICIT | KIND_INFERRED);
  return KIND_EXPLICIT;
}

class MemoryKv {
  constructor() {
    this.map = new Map();
  }

  async get(key) {
    return this.map.get(key);
  }

  async put(key, value) {
    this.map.set(key, value);
  }

  async del(key) {
    this.map.delete(key);
  }

  async clear() {
    this.map.clear();
  }

  async batch(ops) {
    for (const op of ops || []) {
      if (!op) continue;
      if (op.type === 'del') this.map.delete(op.key);
      else this.map.set(op.key, op.value);
    }
  }

  async *entries(prefix = '') {
    const keys = Array.from(this.map.keys())
      .filter((key) => key.startsWith(prefix))
      .sort();
    for (const key of keys) yield [key, this.map.get(key)];
  }

  async close() {}
}

class JsonFileKv extends MemoryKv {
  constructor(filePath) {
    super();
    this.filePath = filePath;
    this.loaded = false;
    this.dirty = false;
  }

  async open() {
    if (this.loaded) return;
    this.loaded = true;
    const fs = __dynamicRequire('node:fs');
    const path = __dynamicRequire('node:path');
    if (!fs || !path) throw new Error('Persistent stores need node:fs in this runtime');
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    if (!fs.existsSync(this.filePath)) return;
    const text = fs.readFileSync(this.filePath, 'utf8');
    if (!text.trim()) return;
    const data = JSON.parse(text);
    this.map = new Map(Array.isArray(data.entries) ? data.entries : []);
  }

  async flush() {
    if (!this.loaded || !this.dirty) return;
    const fs = __dynamicRequire('node:fs');
    const path = __dynamicRequire('node:path');
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ entries: Array.from(this.map.entries()) }), 'utf8');
    fs.renameSync(tmp, this.filePath);
    this.dirty = false;
  }

  async get(key) {
    await this.open();
    return super.get(key);
  }

  async put(key, value) {
    await this.open();
    await super.put(key, value);
    this.dirty = true;
    await this.flush();
  }

  async del(key) {
    await this.open();
    await super.del(key);
    this.dirty = true;
    await this.flush();
  }

  async clear() {
    await this.open();
    await super.clear();
    this.dirty = true;
    await this.flush();
  }

  async batch(ops) {
    await this.open();
    await super.batch(ops);
    this.dirty = true;
    await this.flush();
  }

  async *entries(prefix = '') {
    await this.open();
    yield* super.entries(prefix);
  }

  async close() {
    await this.flush();
  }
}

class ClassicLevelKv {
  constructor(location) {
    const classic = __dynamicRequire('classic-level');
    const ClassicLevel = classic && (classic.ClassicLevel || classic.Level || classic.default);
    if (!ClassicLevel) throw new Error('classic-level is not installed');
    const fs = __dynamicRequire('node:fs');
    const path = __dynamicRequire('node:path');
    if (fs && path) fs.mkdirSync(path.dirname(location), { recursive: true });
    this.db = new ClassicLevel(location, { valueEncoding: 'json', createIfMissing: true, errorIfExists: false });
    this.opened = false;
  }

  async open() {
    if (this.opened) return;
    if (typeof this.db.open === 'function') await this.db.open();
    this.opened = true;
  }

  async get(key) {
    await this.open();
    try {
      return await this.db.get(key);
    } catch (e) {
      if (e && (e.notFound || e.code === 'LEVEL_NOT_FOUND' || e.code === 'NOT_FOUND')) return undefined;
      throw e;
    }
  }

  async put(key, value) {
    await this.open();
    await this.db.put(key, value);
  }

  async del(key) {
    await this.open();
    await this.db.del(key);
  }

  async clear() {
    await this.open();
    if (typeof this.db.clear === 'function') await this.db.clear();
    else {
      const ops = [];
      for await (const [key] of this.entries('')) ops.push({ type: 'del', key });
      if (ops.length) await this.batch(ops);
    }
  }

  async batch(ops) {
    await this.open();
    if (!ops || !ops.length) return;
    await this.db.batch(ops);
  }

  async *entries(prefix = '') {
    await this.open();
    const gte = prefix;
    const lt = prefix + '\uffff';
    const iterator = this.db.iterator({ gte, lt });
    for await (const item of iterator) {
      if (Array.isArray(item)) yield item;
      else if (item && Array.isArray(item.key)) yield item.key;
    }
  }

  async close() {
    if (this.db && typeof this.db.close === 'function') await this.db.close();
  }
}

class IndexedDbKv {
  constructor(name) {
    this.name = name;
    this.dbPromise = null;
  }

  open() {
    if (this.dbPromise) return this.dbPromise;
    const idb = typeof globalThis !== 'undefined' ? globalThis.indexedDB : null;
    if (!idb) throw new Error('IndexedDB is not available in this runtime');
    this.dbPromise = new Promise((resolve, reject) => {
      const req = idb.open(`eyeling:${this.name}`, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
      };
      req.onerror = () => reject(req.error || new Error('Failed to open IndexedDB store'));
      req.onsuccess = () => resolve(req.result);
    });
    return this.dbPromise;
  }

  async __tx(mode, fn) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('kv', mode);
      const store = tx.objectStore('kv');
      let value;
      tx.oncomplete = () => resolve(value);
      tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed'));
      tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
      try {
        value = fn(store, resolve, reject);
      } catch (e) {
        try { tx.abort(); } catch {}
        reject(e);
      }
    });
  }

  async get(key) {
    return this.__tx('readonly', (store, resolve, reject) => {
      const req = store.get(key);
      req.onerror = () => reject(req.error);
      req.onsuccess = () => resolve(req.result);
    });
  }

  async put(key, value) {
    return this.__tx('readwrite', (store) => {
      store.put(value, key);
    });
  }

  async del(key) {
    return this.__tx('readwrite', (store) => {
      store.delete(key);
    });
  }

  async clear() {
    return this.__tx('readwrite', (store) => {
      store.clear();
    });
  }

  async batch(ops) {
    return this.__tx('readwrite', (store) => {
      for (const op of ops || []) {
        if (op.type === 'del') store.delete(op.key);
        else store.put(op.value, op.key);
      }
    });
  }

  async *entries(prefix = '') {
    const db = await this.open();
    const rows = await new Promise((resolve, reject) => {
      const tx = db.transaction('kv', 'readonly');
      const store = tx.objectStore('kv');
      const out = [];
      const range = globalThis.IDBKeyRange.bound(prefix, prefix + '\uffff', false, true);
      const req = store.openCursor(range);
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) return;
        out.push([cursor.key, cursor.value]);
        cursor.continue();
      };
      tx.oncomplete = () => resolve(out);
      tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed'));
    });
    for (const row of rows) yield row;
  }

  async close() {
    if (!this.dbPromise) return;
    const db = await this.dbPromise;
    if (db && typeof db.close === 'function') db.close();
  }
}

class MemoryFactStore {
  constructor() {
    this.map = new Map();
  }

  async add(triple, kind = 'explicit') {
    const key = tripleToStoreKey(triple);
    const prev = this.map.get(key);
    const mask = kindMask(kind);
    if (prev) {
      const nextKind = prev.kind | mask;
      if (nextKind !== prev.kind) prev.kind = nextKind;
      return false;
    }
    this.map.set(key, { triple, kind: mask });
    return true;
  }

  async batchAdd(triples, kind = 'explicit') {
    let n = 0;
    for (const triple of triples || []) if (await this.add(triple, kind)) n += 1;
    return n;
  }

  async has(triple) {
    return this.map.has(tripleToStoreKey(triple));
  }

  async kindOf(triple) {
    const row = this.map.get(tripleToStoreKey(triple));
    return row ? row.kind : 0;
  }

  async *match(s, p, o) {
    const sk = s == null ? null : termToStoreKey(s);
    const pk = p == null ? null : termToStoreKey(p);
    const ok = o == null ? null : termToStoreKey(o);
    for (const { triple } of this.map.values()) {
      if (sk !== null && termToStoreKey(triple.s) !== sk) continue;
      if (pk !== null && termToStoreKey(triple.p) !== pk) continue;
      if (ok !== null && termToStoreKey(triple.o) !== ok) continue;
      yield triple;
    }
  }

  async clear() {
    this.map.clear();
  }

  async close() {}
}

class PersistentFactStore {
  constructor(kv, options = {}) {
    this.kv = kv;
    this.termCacheByKey = new Map();
    this.termCacheById = new Map();
    this.name = options.name || 'default';
  }

  async clear() {
    await this.kv.clear();
    this.termCacheByKey.clear();
    this.termCacheById.clear();
  }

  async __nextTermId() {
    const key = 'meta/nextTermId';
    const current = Number((await this.kv.get(key)) || 1);
    await this.kv.put(key, current + 1);
    return idPart(current);
  }

  async __idForTerm(term, create) {
    const canonical = termToStoreKey(term);
    if (this.termCacheByKey.has(canonical)) return this.termCacheByKey.get(canonical);
    const byLexKey = `term/byLex/${base64url(canonical)}`;
    const found = await this.kv.get(byLexKey);
    if (found !== undefined) {
      this.termCacheByKey.set(canonical, found);
      return found;
    }
    if (!create) return null;
    const id = await this.__nextTermId();
    const json = termToJson(term);
    await this.kv.batch([
      { type: 'put', key: byLexKey, value: id },
      { type: 'put', key: `term/byId/${id}`, value: json },
    ]);
    this.termCacheByKey.set(canonical, id);
    this.termCacheById.set(id, term);
    return id;
  }

  async __termById(id) {
    if (this.termCacheById.has(id)) return this.termCacheById.get(id);
    const json = await this.kv.get(`term/byId/${id}`);
    if (json === undefined) throw new Error(`Corrupt fact store: missing term ${id}`);
    const term = termFromJson(json);
    this.termCacheById.set(id, term);
    return term;
  }

  async __tripleFromIds(sid, pid, oid) {
    return new Triple(await this.__termById(sid), await this.__termById(pid), await this.__termById(oid));
  }

  async add(triple, kind = 'explicit') {
    const sid = await this.__idForTerm(triple.s, true);
    const pid = await this.__idForTerm(triple.p, true);
    const oid = await this.__idForTerm(triple.o, true);
    const mask = kindMask(kind);
    const primary = `triple/${sid}/${pid}/${oid}`;
    const prev = await this.kv.get(primary);
    if (prev !== undefined) {
      const nextKind = (typeof prev === 'number' ? prev : prev.kind || 0) | mask;
      if (nextKind !== prev) await this.kv.put(primary, nextKind);
      return false;
    }
    await this.kv.batch([
      { type: 'put', key: primary, value: mask },
      { type: 'put', key: `i/spo/${sid}/${pid}/${oid}`, value: mask },
      { type: 'put', key: `i/pos/${pid}/${oid}/${sid}`, value: mask },
      { type: 'put', key: `i/osp/${oid}/${sid}/${pid}`, value: mask },
    ]);
    return true;
  }

  async batchAdd(triples, kind = 'explicit') {
    let n = 0;
    for (const triple of triples || []) if (await this.add(triple, kind)) n += 1;
    return n;
  }

  async has(triple) {
    return (await this.kindOf(triple)) !== 0;
  }

  async kindOf(triple) {
    const sid = await this.__idForTerm(triple.s, false);
    if (sid === null) return 0;
    const pid = await this.__idForTerm(triple.p, false);
    if (pid === null) return 0;
    const oid = await this.__idForTerm(triple.o, false);
    if (oid === null) return 0;
    const value = await this.kv.get(`triple/${sid}/${pid}/${oid}`);
    return typeof value === 'number' ? value : value && typeof value.kind === 'number' ? value.kind : 0;
  }

  async __idsForPattern(s, p, o) {
    const sid = s == null ? null : await this.__idForTerm(s, false);
    const pid = p == null ? null : await this.__idForTerm(p, false);
    const oid = o == null ? null : await this.__idForTerm(o, false);
    if ((s != null && sid === null) || (p != null && pid === null) || (o != null && oid === null)) return null;
    return { sid, pid, oid };
  }

  __scanPlan(sid, pid, oid) {
    if (sid && pid && oid) return { index: 'triple', prefix: `triple/${sid}/${pid}/${oid}`, order: 'spo' };
    if (sid && pid) return { index: 'spo', prefix: `i/spo/${sid}/${pid}/`, order: 'spo' };
    if (pid && oid) return { index: 'pos', prefix: `i/pos/${pid}/${oid}/`, order: 'pos' };
    if (sid && oid) return { index: 'osp', prefix: `i/osp/${oid}/${sid}/`, order: 'osp' };
    if (pid) return { index: 'pos', prefix: `i/pos/${pid}/`, order: 'pos' };
    if (sid) return { index: 'spo', prefix: `i/spo/${sid}/`, order: 'spo' };
    if (oid) return { index: 'osp', prefix: `i/osp/${oid}/`, order: 'osp' };
    return { index: 'spo', prefix: 'i/spo/', order: 'spo' };
  }

  __decodeIndexKey(key, plan) {
    if (plan.index === 'triple') {
      const parts = key.split('/');
      return { sid: parts[1], pid: parts[2], oid: parts[3] };
    }
    const rest = key.slice(`i/${plan.index}/`.length).split('/');
    if (plan.order === 'spo') return { sid: rest[0], pid: rest[1], oid: rest[2] };
    if (plan.order === 'pos') return { pid: rest[0], oid: rest[1], sid: rest[2] };
    return { oid: rest[0], sid: rest[1], pid: rest[2] };
  }

  async *match(s, p, o) {
    const ids = await this.__idsForPattern(s, p, o);
    if (!ids) return;
    const plan = this.__scanPlan(ids.sid, ids.pid, ids.oid);
    const seen = new Set();
    for await (const [key] of this.kv.entries(plan.prefix)) {
      const row = this.__decodeIndexKey(key, plan);
      if (ids.sid && row.sid !== ids.sid) continue;
      if (ids.pid && row.pid !== ids.pid) continue;
      if (ids.oid && row.oid !== ids.oid) continue;
      const primary = `${row.sid}/${row.pid}/${row.oid}`;
      if (seen.has(primary)) continue;
      seen.add(primary);
      yield this.__tripleFromIds(row.sid, row.pid, row.oid);
    }
  }

  async close() {
    if (this.kv && typeof this.kv.close === 'function') await this.kv.close();
  }
}

function nodeStoreLocation(name, storePath) {
  const path = __dynamicRequire('node:path');
  const os = __dynamicRequire('node:os');
  if (!path || !os) return null;
  const base = storePath || path.join(os.homedir ? os.homedir() : '.', '.eyeling-store');
  return path.join(base, safeStoreName(name));
}

async function createPersistentFactStore(options = {}) {
  const name = typeof options === 'string' ? options : options.name || 'default';
  const clear = !!(options && options.clear);
  let kv;

  if (typeof globalThis !== 'undefined' && globalThis.indexedDB && !__dynamicRequire('node:fs')) {
    kv = new IndexedDbKv(name);
  } else {
    const location = nodeStoreLocation(name, options && options.path);
    try {
      kv = new ClassicLevelKv(location);
    } catch {
      kv = new JsonFileKv(`${location}.json`);
    }
  }

  const store = new PersistentFactStore(kv, { name });
  if (clear) await store.clear();
  return store;
}

async function createFactStore(options = null) {
  if (!options) return new MemoryFactStore();
  if (typeof options === 'string') return createPersistentFactStore({ name: options });
  if (options.type === 'memory') return new MemoryFactStore();
  if (options.backend === 'memory') return new MemoryFactStore();
  return createPersistentFactStore(options);
}

async function collectStore(store) {
  const out = [];
  for await (const tr of store.match(null, null, null)) out.push(tr);
  return out;
}

module.exports = {
  KIND_EXPLICIT,
  KIND_INFERRED,
  MemoryFactStore,
  PersistentFactStore,
  createFactStore,
  createPersistentFactStore,
  collectStore,
  termToStoreKey,
  tripleToStoreKey,
  termToJson,
  termFromJson,
  tripleToJson,
  tripleFromJson,
};

  };
  __modules["lib/time.js"] = function(require, module, exports){
/**
 * Eyeling Reasoner — time
 *
 * Date/time parsing and formatting helpers (e.g., xsd:dateTime handling) used
 * by time-related builtins and normalization code.
 */

'use strict';

// Deterministic time support used by time:* builtins.
// This logic is kept in its own module so the core engine stays focused.

// If set, overrides time:localTime across the whole run.
// Store as xsd:dateTime *lexical* string (no quotes).
let fixedNowLex = null;

// If not fixed, memoize one value per run to avoid re-firing rules.
let runNowLex = null;

function localIsoDateTimeString(d) {
  function pad(n, width = 2) {
    return String(n).padStart(width, '0');
  }
  const year = d.getFullYear();
  const month = d.getMonth() + 1;
  const day = d.getDate();
  const hour = d.getHours();
  const min = d.getMinutes();
  const sec = d.getSeconds();
  const ms = d.getMilliseconds();
  const offsetMin = -d.getTimezoneOffset(); // minutes east of UTC
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  const oh = Math.floor(abs / 60);
  const om = abs % 60;
  const msPart = ms ? '.' + String(ms).padStart(3, '0') : '';
  return (
    pad(year, 4) +
    '-' +
    pad(month) +
    '-' +
    pad(day) +
    'T' +
    pad(hour) +
    ':' +
    pad(min) +
    ':' +
    pad(sec) +
    msPart +
    sign +
    pad(oh) +
    ':' +
    pad(om)
  );
}

function utcIsoDateTimeStringFromEpochSeconds(sec) {
  const ms = sec * 1000;
  const d = new Date(ms);
  function pad(n, w = 2) {
    return String(n).padStart(w, '0');
  }
  const year = d.getUTCFullYear();
  const month = d.getUTCMonth() + 1;
  const day = d.getUTCDate();
  const hour = d.getUTCHours();
  const min = d.getUTCMinutes();
  const s2 = d.getUTCSeconds();
  const ms2 = d.getUTCMilliseconds();
  const msPart = ms2 ? '.' + String(ms2).padStart(3, '0') : '';
  return (
    pad(year, 4) +
    '-' +
    pad(month) +
    '-' +
    pad(day) +
    'T' +
    pad(hour) +
    ':' +
    pad(min) +
    ':' +
    pad(s2) +
    msPart +
    '+00:00'
  );
}

function getNowLex() {
  if (fixedNowLex) return fixedNowLex;
  if (runNowLex) return runNowLex;
  runNowLex = localIsoDateTimeString(new Date());
  return runNowLex;
}

function setFixedNowLex(v) {
  fixedNowLex = v ? String(v) : null;
  // When fixed changes, clear memoized run value.
  runNowLex = null;
}

function resetRunNowLex() {
  runNowLex = null;
}

module.exports = {
  getNowLex,
  setFixedNowLex,
  resetRunNowLex,
  utcIsoDateTimeStringFromEpochSeconds,
};

  };
  __modules["lib/trace.js"] = function(require, module, exports){
/**
 * Eyeling Reasoner — trace
 *
 * Debugging/tracing utilities used to record and inspect reasoning steps.
 */

'use strict';

// Small module for debug/trace printing (log:trace) and its run-level state.
// Kept separate from engine.js so browser playground + CLI can share behavior.

let tracePrefixes = null;

function getTracePrefixes() {
  return tracePrefixes;
}

function setTracePrefixes(v) {
  tracePrefixes = v;
}

function writeTraceLine(line) {
  // Prefer stderr in Node, fall back to console.error elsewhere.
  try {
    if (typeof process !== 'undefined' && process.stderr && typeof process.stderr.write === 'function') {
      process.stderr.write(String(line) + '\n');
      return;
    }
  } catch (_) {}
  try {
    if (typeof console !== 'undefined' && typeof console.error === 'function') console.error(line);
  } catch (_) {}
}

module.exports = {
  getTracePrefixes,
  setTracePrefixes,
  writeTraceLine,
};

  };

  function __normPath(p){
    const segs = [];
    for (const part of p.split("/")) {
      if (!part || part === ".") continue;
      if (part === "..") segs.pop();
      else segs.push(part);
    }
    return segs.join("/");
  }
  function __resolve(fromId, req){
    if (!(req && (req.startsWith("./") || req.startsWith("../")))) return req;
    const base = fromId.split("/").slice(0, -1).join("/");
    let p = base ? (base + "/" + req) : req;
    p = __normPath(p);
    if (!p.endsWith(".js") && !p.endsWith(".json")) p += ".js";
    return p;
  }
  function __makeRequire(fromId){
    function r(req){
      if (!(req && (req.startsWith("./") || req.startsWith("../")))) {
        if (__outerRequire) return __outerRequire(req);
        throw new Error("Cannot require external module: " + req);
      }
      const id = __resolve(fromId, req);
      if (!__modules[id]) {
        if (__outerRequire) return __outerRequire(req);
        throw new Error("Cannot find bundled module: " + id);
      }
      if (__cache[id]) return __cache[id].exports;
      const m = { exports: {} };
      __cache[id] = m;
      __modules[id](__makeRequire(id), m, m.exports);
      return m.exports;
    }
    r.main = (__outerRequire && __outerRequire.main) ? __outerRequire.main : null;
    return r;
  }

  function __loadEntry(){
    const id = "lib/entry.js";
    if (!__modules[id]) throw new Error("Missing entry module: " + id);
    if (__cache[id]) return __cache[id].exports;
    const m = { exports: {} };
    __cache[id] = m;
    __modules[id](__makeRequire(id), m, m.exports);
    return m.exports;
  }
  const __entry = __loadEntry();
  const __api = __entry;

  try { if (__outerModule && __outerModule.exports) __outerModule.exports = __api; } catch (ignoredError) {}
  try { if (__outerSelf) __outerSelf.eyeling = __api; } catch (ignoredError) {}

  // ---- playground.html compatibility ----
  // The original monolithic eyeling.js exposed internal functions/flags as globals.
  // playground.html still uses these via importScripts(...) inside a web worker.
  try {
    if (__outerSelf && __entry) {
      if (typeof __entry.lex === "function") __outerSelf.lex = __entry.lex;
      if (typeof __entry.Parser === "function") __outerSelf.Parser = __entry.Parser;
      if (typeof __entry.forwardChain === "function") __outerSelf.forwardChain = __entry.forwardChain;
      if (typeof __entry.materializeRdfLists === "function") __outerSelf.materializeRdfLists = __entry.materializeRdfLists;
      if (typeof __entry.isGroundTriple === "function") __outerSelf.isGroundTriple = __entry.isGroundTriple;
      if (typeof __entry.printExplanation === "function") __outerSelf.printExplanation = __entry.printExplanation;
      if (typeof __entry.renderProofDocument === "function") __outerSelf.renderProofDocument = __entry.renderProofDocument;
      if (typeof __entry.tripleToN3 === "function") __outerSelf.tripleToN3 = __entry.tripleToN3;
      if (typeof __entry.collectOutputStringsFromFacts === "function") __outerSelf.collectOutputStringsFromFacts = __entry.collectOutputStringsFromFacts;
      if (typeof __entry.prettyPrintQueryTriples === "function") __outerSelf.prettyPrintQueryTriples = __entry.prettyPrintQueryTriples;

      const def = (name, getFn, setFn) => {
        try {
          if (typeof Object.defineProperty === "function") {
            Object.defineProperty(__outerSelf, name, {
              configurable: true,
              get: (typeof getFn === "function") ? getFn : undefined,
              set: (typeof setFn === "function") ? setFn : undefined,
            });
          } else {
            if (typeof getFn === "function") __outerSelf[name] = getFn();
          }
        } catch (ignoredError) {}
      };

      def("enforceHttpsEnabled", __entry.getEnforceHttpsEnabled, __entry.setEnforceHttpsEnabled);
      def("proofCommentsEnabled", __entry.getProofCommentsEnabled, __entry.setProofCommentsEnabled);
      def("__tracePrefixes", __entry.getTracePrefixes, __entry.setTracePrefixes);
    }
  } catch (ignoredError) {}

  try {
    if (__outerModule && __outerRequire && __outerRequire.main === __outerModule && typeof __entry.main === "function") {
      const __mainResult = __entry.main();
      if (__mainResult && typeof __mainResult.then === "function") {
        __mainResult.catch((e) => {
          try { if (typeof console !== "undefined" && console.error) console.error(e && e.stack ? e.stack : e && e.message ? e.message : String(e)); } catch (ignoredError) {}
          try { if (typeof process !== "undefined" && process.exit) process.exit(1); } catch (ignoredError) {}
        });
      }
    }
  } catch (ignoredError) {}
})();
