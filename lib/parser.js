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
