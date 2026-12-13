'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const ROOT = path.resolve(__dirname, '..');
// Direct eyeling.js bundle API (in-process) for testing reasonStream/onDerived.
// This is the API surface used by playground.html (browser/worker).
const { reasonStream, parseN3Text: parseN3TextBundle } = require('../eyeling.js');
const { reason, reasonRdfJs, rdfjs, parseN3Text } = require('../index.js');

// Run reason() in a subprocess with stderr captured, so expected parse errors
// don't spam the parent process' stderr (while still being available as e.stderr).
const DEFAULT_MAX_BUFFER = 200 * 1024 * 1024;

function reasonQuiet(opt, input) {
  const payloadB64 = Buffer.from(JSON.stringify({ opt, input }), 'utf8').toString('base64');

  // Allow tests to bump buffers similarly to the in-process API.
  const maxBuffer =
    opt && typeof opt === 'object' && !Array.isArray(opt) && typeof opt.maxBuffer === 'number'
      ? opt.maxBuffer
      : DEFAULT_MAX_BUFFER;

  const childCode = `
    const payload = JSON.parse(Buffer.from(process.argv[1], 'base64').toString('utf8'));
    const mod = require(${JSON.stringify(ROOT)});
    const reason = (mod && mod.reason) || (mod && mod.default && mod.default.reason);

    try {
      const out = reason(payload.opt, payload.input);
      if (out != null) process.stdout.write(String(out));
      process.exit(0);
    } catch (e) {
      let code = 1;
      if (e && typeof e === 'object' && 'code' in e) {
        const c = e.code;
        const n = typeof c === 'number' ? c : (typeof c === 'string' && /^\\d+$/.test(c) ? Number(c) : null);
        if (Number.isInteger(n)) code = n;
      }

      // Forward captured stderr from the inner reason() wrapper (if any),
      // otherwise print the error itself.
      if (e && typeof e === 'object' && e.stderr) process.stderr.write(String(e.stderr));
      else if (e && e.stack) process.stderr.write(String(e.stack));
      else process.stderr.write(String(e));

      process.exit(code);
    }
  `;

  const r = spawnSync(process.execPath, ['-e', childCode, payloadB64], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer,
  });

  if (r.error) throw r.error;
  if (r.status === 0) return r.stdout;

  const err = new Error(`reason() failed with exit ${r.status}`);
  err.code = r.status;
  err.stdout = r.stdout;
  err.stderr = r.stderr;
  throw err;
}

const { detail, failResult, info, pass } = require('./report');

function unnumberedName(name) {
  return String(name).replace(/^\d+[a-z]*\s+/i, '');
}

function msNow() {
  return Date.now();
}

function mustMatch(output, re, label) {
  assert.match(output, re, label || `Expected output to match ${re}`);
}

function mustNotMatch(output, re, label) {
  assert.ok(!re.test(output), label || `Expected output NOT to match ${re}`);
}

function countMatches(output, re) {
  // ensure global counting without mutating caller regex
  const flags = re.flags.includes('g') ? re.flags : re.flags + 'g';
  const rg = new RegExp(re.source, flags);
  let c = 0;
  while (rg.exec(output)) c++;
  return c;
}

function mustOccurExactly(output, re, n, label) {
  const c = countMatches(output, re);
  assert.equal(c, n, label || `Expected ${n} matches of ${re}, got ${c}`);
}

const EX = 'http://example.org/';
// Helper to build a URI quickly
const U = (path) => `<${EX}${path}>`;

// Derived triples carrying `pred`, sorted, for order-independent assertions.
const derivedWith = (out, pred) =>
  String(out)
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.includes(` ${pred} `))
    .sort();

function parentChainN3(n) {
  // n links => n+1 nodes: n0->n1->...->nN
  let s = '';
  for (let i = 0; i < n; i++) {
    s += `${U(`n${i}`)} ${U('parent')} ${U(`n${i + 1}`)}.\n`;
  }
  s += `
{ ?x ${U('parent')} ?y } => { ?x ${U('ancestor')} ?y }.
{ ?x ${U('parent')} ?y. ?y ${U('ancestor')} ?z } => { ?x ${U('ancestor')} ?z }.
`;
  return s;
}

function subclassChainN3(n) {
  let s = '';
  for (let i = 0; i <= n; i++) {
    s += `${U(`C${i}`)} ${U('sub')} ${U(`C${i + 1}`)}.\n`;
  }
  s += `${U('x')} ${U('type')} ${U('C0')}.\n`;
  s += `{ ?s ${U('type')} ?a. ?a ${U('sub')} ?b } => { ?s ${U('type')} ?b }.\n`;
  return s;
}

function ruleChainN3(n) {
  let s = '';
  for (let i = 0; i < n; i++) {
    s += `{ ${U('s')} ${U(`p${i}`)} ${U('o')}. } => { ${U('s')} ${U(`p${i + 1}`)} ${U('o')}. }.\n`;
  }
  s += `${U('s')} ${U('p0')} ${U('o')}.\n`;
  return s;
}

function binaryTreeParentN3(depth) {
  const maxNode = (1 << (depth + 1)) - 2;
  let s = '';

  for (let i = 0; i <= maxNode; i++) {
    const left = 2 * i + 1;
    const right = 2 * i + 2;
    if (left <= maxNode) s += `${U(`t${i}`)} ${U('parent')} ${U(`t${left}`)}.\n`;
    if (right <= maxNode) s += `${U(`t${i}`)} ${U('parent')} ${U(`t${right}`)}.\n`;
  }

  s += `
{ ?x ${U('parent')} ?y } => { ?x ${U('ancestor')} ?y }.
{ ?x ${U('parent')} ?y. ?y ${U('ancestor')} ?z } => { ?x ${U('ancestor')} ?z }.
`;
  return s;
}

function transitiveClosureN3(pred) {
  return `
{ ?a ${U(pred)} ?b. ?b ${U(pred)} ?c } => { ?a ${U(pred)} ?c }.
`;
}

function reachabilityGraphN3(n) {
  let s = '';
  for (let i = 0; i < n; i++) {
    s += `${U(`g${i}`)} ${U('edge')} ${U(`g${i + 1}`)}.\n`;
  }
  if (n >= 6) {
    s += `${U('g0')} ${U('edge')} ${U('g3')}.\n`;
    s += `${U('g2')} ${U('edge')} ${U('g5')}.\n`;
    s += `${U('g1')} ${U('edge')} ${U('g4')}.\n`;
  }
  s += `
{ ?a ${U('edge')} ?b } => { ?a ${U('reach')} ?b }.
{ ?a ${U('edge')} ?b. ?b ${U('reach')} ?c } => { ?a ${U('reach')} ?c }.
`;
  return s;
}

function diamondSubclassN3() {
  return `
${U('A')} ${U('sub')} ${U('B')}.
${U('A')} ${U('sub')} ${U('C')}.
${U('B')} ${U('sub')} ${U('D')}.
${U('C')} ${U('sub')} ${U('D')}.
${U('x')} ${U('type')} ${U('A')}.

{ ?s ${U('type')} ?a. ?a ${U('sub')} ?b } => { ?s ${U('type')} ?b }.
`;
}

function join3HopN3(k) {
  let s = '';
  for (let i = 0; i < k; i++) {
    s += `${U(`j${i}`)} ${U('p')} ${U(`j${i + 1}`)}.\n`;
  }
  s += `
{ ?x ${U('p')} ?y. ?y ${U('p')} ?z. ?z ${U('p')} ?w } => { ?x ${U('p3')} ?w }.
`;
  return s;
}

function sameAsN3() {
  return `
${U('a')} ${U('sameAs')} ${U('b')}.
${U('a')} ${U('p')} ${U('o')}.

{ ?x ${U('sameAs')} ?y } => { ?y ${U('sameAs')} ?x }.
{ ?x ${U('sameAs')} ?y. ?x ?p ?o } => { ?y ?p ?o }.
`;
}

function ruleBranchJoinN3() {
  return `
${U('s')} ${U('p')} ${U('o')}.

{ ${U('s')} ${U('p')} ${U('o')}. } => { ${U('s')} ${U('q')} ${U('o')}. }.
{ ${U('s')} ${U('p')} ${U('o')}. } => { ${U('s')} ${U('r')} ${U('o')}. }.
{ ${U('s')} ${U('q')} ${U('o')}. ${U('s')} ${U('r')} ${U('o')}. } => { ${U('s')} ${U('qr')} ${U('o')}. }.
`;
}

function bigFactsN3(n) {
  let s = '';
  for (let i = 0; i < n; i++) {
    s += `${U('x')} ${U('p')} ${U(`o${i}`)}.\n`;
  }
  s += `{ ?s ${U('p')} ?o } => { ?s ${U('q')} ?o }.\n`;
  return s;
}

function negativeEntailmentBatchN3(n) {
  let s = '';
  for (let i = 0; i < n; i++) {
    s += `${U('x')} ${U('ok')} ${U(`v${i}`)}.\n`;
  }
  s += `${U('x')} ${U('forbidden')} ${U('boom')}.\n`;
  s += `{ ?s ${U('forbidden')} ?o. } => false.\n`;
  return s;
}

function symmetricTransitiveN3() {
  return `
${U('a')} ${U('friend')} ${U('b')}.
${U('b')} ${U('friend')} ${U('c')}.
${U('c')} ${U('friend')} ${U('d')}.

{ ?x ${U('friend')} ?y } => { ?y ${U('friend')} ?x }.
{ ?a ${U('friend')} ?b } => { ?a ${U('reachFriend')} ?b }.
{ ?a ${U('friend')} ?b. ?b ${U('reachFriend')} ?c } => { ?a ${U('reachFriend')} ?c }.
`;
}

const cases = [
  {
    name: '00s a match that pairs an old fact with a new one still fires',
    // The forward sweep skips a body match whose every goal binds a fact it has
    // already seen. A match that mixes one old fact with one new one is not
    // such a match: :p never grows, so the join only ever completes with an
    // old :p and the :q the round before derived.
    opt: { proofComments: false },
    input: `
@prefix : <http://example.org/> .
:a :p :b .
:b :h1 :t .
:t :h2 :c .
{ ?X :p ?Y. ?Y :q ?Z } => { ?X :r ?Z } .
{ ?X :h1 ?M. ?M :h2 ?Z } => { ?X :q ?Z } .
`,
    check(out) {
      const s = String(out);
      assert.match(s, /:b\s+:q\s+:c\s*\./);
      assert.match(s, /:a\s+:r\s+:c\s*\./);
    },
  },
  {
    name: '00s a new fact in the middle of a three-goal body still fires',
    // Here the new fact is neither first nor last: the goals on both sides of
    // :mid can only bind facts that were already there.
    opt: { proofComments: false },
    input: `
@prefix : <http://example.org/> .
:x :up :m .
:y :up :n .
:m :h1 :t .
:t :h2 :n .
{ ?X :up ?M. ?M :mid ?N. ?Y :up ?N } => { ?X :peer ?Y } .
{ ?A :h1 ?T. ?T :h2 ?B } => { ?A :mid ?B } .
`,
    check(out) {
      const s = String(out);
      assert.match(s, /:m\s+:mid\s+:n\s*\./);
      assert.match(s, /:x\s+:peer\s+:y\s*\./);
    },
  },
  {
    name: '00s transitive closure over a cycle is still complete',
    // Every round after the first joins an old edge against a closure fact the
    // previous round added, and the reflexive answers only appear on the last
    // one, so a sweep that pruned too much would come up short here.
    opt: { proofComments: false },
    input: `
@prefix : <http://example.org/> .
:a :e :b .
:b :e :c .
:c :e :a .
{ ?X :e ?Y } => { ?X :tc ?Y } .
{ ?X :e ?Z. ?Z :tc ?Y } => { ?X :tc ?Y } .
`,
    check(out) {
      const s = String(out);
      for (const x of ['a', 'b', 'c']) {
        for (const y of ['a', 'b', 'c']) {
          assert.match(s, new RegExp(`:${x}\\s+:tc\\s+:${y}\\s*\\.`), `missing :${x} :tc :${y}`);
        }
      }
    },
  },
  {
    name: '00r a backward proof that cannot terminate stops at its own limit (expect exit 75)',
    // Right-recursive tc over a 2-cycle with a bound object. Without a limit the
    // search stack grows until V8 aborts on an out-of-memory, which is not
    // catchable and reports nothing useful.
    opt: { proofComments: false, maxFrames: 3000 },
    input: `
@prefix : <http://example.org/> .
:n1 :par :n2 .
:n2 :par :n1 .
{ ?X :tc ?Y } <= { ?X :par ?Y } .
{ ?X :tc ?Y } <= { ?X :par ?Z . ?Z :tc ?Y } .
{ ?X :tc :n1 } => { ?X :found :n1 } .
`,
    expectErrorCode: 75,
  },
  {
    name: '00r the frame limit does not fire on a proof that terminates',
    // Depth, not work: this recurses far enough to answer and stays well inside
    // a limit that the diverging program above blows through immediately.
    opt: { proofComments: false, maxFrames: 3000 },
    input: `
@prefix : <http://example.org/> .
:n1 :par :n2 .
:n2 :par :n3 .
:n3 :par :n4 .
{ ?X :tc ?Y } <= { ?X :par ?Y } .
{ ?X :tc ?Y } <= { ?X :par ?Z . ?Z :tc ?Y } .
{ :n1 :tc ?Y } => { :n1 :reaches ?Y } .
`,
    check(out) {
      const s = String(out);
      assert.match(s, /:n1\s+:reaches\s+:n2\s*\./);
      assert.match(s, /:n1\s+:reaches\s+:n3\s*\./);
      assert.match(s, /:n1\s+:reaches\s+:n4\s*\./);
    },
  },
  {
    name: '00r maxFrames 0 removes the limit',
    opt: { proofComments: false, maxFrames: 0 },
    input: `
@prefix : <http://example.org/> .
:n1 :par :n2 .
:n2 :par :n3 .
{ ?X :tc ?Y } <= { ?X :par ?Y } .
{ ?X :tc ?Y } <= { ?X :par ?Z . ?Z :tc ?Y } .
{ :n1 :tc ?Y } => { :n1 :reaches ?Y } .
`,
    check(out) {
      assert.match(String(out), /:n1\s+:reaches\s+:n3\s*\./);
    },
  },
  {
    name: '00t solution compaction keeps list bindings intact',
    // The fast path in emitSolution only handles bindings that cannot contain a
    // variable. A list has to fall back to the reachability walk.
    opt: { proofComments: false },
    input: `
@prefix : <http://example.org/> .
:a :p (1 2 3) .
{ ?X :p ?L } => { ?X :hasList ?L } .
`,
    check(out) {
      assert.match(String(out), /:a\s+:hasList\s+\(1 2 3\)\s*\./);
    },
  },
  {
    name: '00t solution compaction keeps quoted-formula bindings intact',
    opt: { proofComments: false },
    input: `
@prefix : <http://example.org/> .
:a :says { :b :c :d } .
{ ?X :says ?F } => { ?X :said ?F } .
`,
    check(out) {
      assert.match(String(out), /:a\s+:said\s*\{/);
      assert.match(String(out), /:b\s+:c\s+:d/);
    },
  },
  {
    name: '00t solution compaction keeps a variable reachable through a binding',
    // ?L is bound to a list that still holds ?Y, so ?Y's own binding has to
    // survive compaction for the head to instantiate.
    opt: { proofComments: false },
    input: `
@prefix : <http://example.org/> .
@prefix log: <http://www.w3.org/2000/10/swap/log#> .
:a :p :b .
:a :p :c .
{ ?X :p ?Y } => { ?X :seen ?Y } .
{ ?X :seen ?Y . ?X :seen ?Z } => { ?X :pair (?Y ?Z) } .
`,
    check(out) {
      const s = String(out);
      assert.match(s, /:a\s+:pair\s+\(:b :b\)/);
      assert.match(s, /:a\s+:pair\s+\(:b :c\)/);
      assert.match(s, /:a\s+:pair\s+\(:c :b\)/);
      assert.match(s, /:a\s+:pair\s+\(:c :c\)/);
    },
  },
  {
    name: '00u collectDerived:false still reports every derived fact to onDerived',
    // --stream prints from the callback and discards forwardChain's return value,
    // so it asks for collectDerived:false. That is only safe while the callback
    // still sees everything the collected array would have held.
    run() {
      const { forwardChain, parseN3Text: parseText } = require('../eyeling.js');
      const N = 500;
      const lines = ['@prefix : <http://example.org/> .', '{ ?X :par ?Y } => { ?X :tc ?Y } .'];
      for (let i = 0; i < N; i++) lines.push(`:n${i} :par :m${i} .`);
      const doc = parseText(lines.join('\n'), { keepSourceArtifacts: false });

      const run = (collectDerived) => {
        const seen = [];
        const returned = forwardChain(doc.triples.slice(), doc.frules, doc.brules, (df) => seen.push(df.fact), {
          captureExplanations: false,
          collectDerived,
          prefixes: doc.prefixes,
        });
        return { seen, returned };
      };

      const collected = run(true);
      const streamed = run(false);

      assert.equal(collected.seen.length, N, 'callback missed derivations when collecting');
      assert.equal(streamed.seen.length, N, 'callback missed derivations when not collecting');
      assert.equal(collected.returned.length, N, 'collectDerived:true should return every record');
      assert.equal(streamed.returned.length, 0, 'collectDerived:false should retain nothing');
      return 'ok';
    },
    check(out) {
      assert.equal(out, 'ok');
    },
  },
  {
    name: '00v buffered output is complete across chunk boundaries and matches --stream',
    // Default mode writes in chunks; streaming mode must not buffer at all. Both
    // have to emit every triple, so a dropped final flush or an off-by-one at a
    // chunk edge shows up here. The rule derives well past one chunk.
    run() {
      const os = require('node:os');
      const N = 10000; // > OUTPUT_CHUNK_LINES
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'eyeling-chunk-'));
      const docPath = path.join(tmp, 'many.n3');
      const lines = ['@prefix : <http://example.org/> .', '{ ?X :par ?Y } => { ?X :tc ?Y } .'];
      for (let i = 0; i < N; i++) lines.push(`:n${i} :par :m${i} .`);
      fs.writeFileSync(docPath, lines.join('\n') + '\n', 'utf8');

      const run = (args) => {
        const r = spawnSync(process.execPath, [path.join(ROOT, 'eyeling.js'), ...args], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          maxBuffer: DEFAULT_MAX_BUFFER,
        });
        if (r.error) throw r.error;
        if (r.status !== 0) throw new Error(`CLI failed with exit ${r.status}: ${r.stderr}`);
        return r.stdout;
      };

      try {
        const buffered = run([docPath]);
        const streamed = run(['-t', docPath]);
        const derived = (out) => out.split('\n').filter((l) => l.includes(':tc'));
        assert.equal(derived(buffered).length, N, 'buffered output lost triples');
        assert.equal(derived(streamed).length, N, 'streamed output lost triples');
        assert.deepEqual(derived(buffered), derived(streamed), 'buffering changed the emitted order');
        assert.ok(buffered.endsWith('\n'), 'final chunk was not flushed with its newline');
        return buffered;
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
  },
  {
    name: '00w the fast line parser does not widen what plain N3 accepts: VERSION',
    // parseN3Text now tries the fast line parser for every source, not only in RDF
    // compatibility mode. It must not accept what the N3 parser rejects.
    opt: { proofComments: false },
    input: 'VERSION "1.2"\n<http://e/a> <http://e/p> <http://e/b> .\n',
    expectError: true,
  },
  {
    name: '00w the fast line parser does not widen what plain N3 accepts: quads',
    opt: { proofComments: false },
    input: '<http://e/a> <http://e/p> <http://e/b> <http://e/g> .\n',
    expectError: true,
  },
  {
    name: '00w RDF compatibility mode still accepts a VERSION line',
    opt: { proofComments: false, rdf: true },
    input: 'VERSION "1.2"\n@prefix : <http://e/> .\n:a :p :b .\n{ ?x :p ?y } => { ?x :q ?y } .\n',
    check(out) {
      assert.match(String(out), /:a\s+:q\s+:b\s*\./);
    },
  },
  {
    name: '00w RDF compatibility mode still accepts a fourth graph term',
    // Quads are the fast parser's own extension, so this only holds for a
    // data-only document; reaching check() at all means it parsed.
    opt: { proofComments: false, rdf: true },
    input: '<http://e/a> <http://e/p> <http://e/b> <http://e/g> .\n',
    check(out) {
      assert.equal(typeof out, 'string');
    },
  },
  {
    name: '00w a long string spanning lines survives the fast line parser',
    // The fast parser is line-oriented and raises on an unterminated """...""",
    // so tryParseFastRdfText has to treat a throw as "fall back", not as an error.
    opt: { proofComments: false },
    input: [
      '@prefix : <http://example.org/> .',
      ':s :p """',
      '@prefix : <http://example.org/> .',
      ':Let :param "x" .',
      '""" .',
      '{ :s :p ?O } => { :s :seen ?O } .',
    ].join('\n'),
    check(out) {
      assert.match(String(out), /:s\s+:seen\s+"/);
    },
  },
  {
    name: '00x a single document larger than the argument limit still loads',
    // mergeParsedDocuments appended with push(...doc.triples), which gives every
    // triple its own stack argument slot and overflowed past ~128k. Run through
    // the CLI with a file: an input this size cannot be passed as an argument.
    run() {
      const os = require('node:os');
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'eyeling-large-doc-'));
      const docPath = path.join(tmp, 'large.n3');

      const lines = ['@prefix : <http://example.org/> .', '{ :n0 :par ?Y } => { :n0 :tc ?Y } .'];
      for (let i = 0; i < 150000; i++) lines.push(`:n${i} :par :n${i + 1} .`);
      fs.writeFileSync(docPath, lines.join('\n') + '\n', 'utf8');

      try {
        const r = spawnSync(process.execPath, [path.join(ROOT, 'eyeling.js'), docPath], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          maxBuffer: DEFAULT_MAX_BUFFER,
        });
        if (r.error) throw r.error;
        if (r.status !== 0) {
          const err = new Error(`CLI failed with exit ${r.status}: ${r.stderr}`);
          err.code = r.status;
          throw err;
        }
        return r.stdout;
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
    check(out) {
      assert.match(String(out), /:n0\s+:tc\s+:n1\s*\./);
    },
  },
  {
    name: '00z duplicate detection is value equality, verified per fact',
    opt: { proofComments: false },
    input: `
  @prefix : <http://example.org/> .
  @prefix xsd: <http://www.w3.org/2001/XMLSchema#> .

  :a :b "1.0"^^xsd:decimal .
  :c :d 1 .
  :e :f true .
  :go :go :go .

  { :go :go :go } => { :a :b "1.00"^^xsd:decimal } .
  { :go :go :go } => { :c :d "01"^^xsd:integer } .
  { :go :go :go } => { :e :f "1"^^xsd:boolean } .
  `,
    check(out) {
      const s = String(out);
      // Value-equal numerics are the same fact, so neither is re-derived.
      assert.ok(!s.includes('1.00'), 'decimal duplicate was re-derived');
      assert.ok(!s.includes('"01"'), 'integer duplicate was re-derived');
      // A boolean shares an index key with `true` without being equal to it,
      // so the fact must survive: an index hit alone may not decide membership.
      assert.match(s, /:e\s+:f\s+true\s*\./);
    },
  },
  {
    name: '00y a body whose written order is catastrophic still yields exactly its answers',
    opt: { proofComments: false },
    input: (() => {
      const lines = [
        '@prefix : <http://example.org/> .',
        '{ ?X a :T1 . ?Y a :T2 . ?Z a :T3 . ?X :p ?Y . ?Y :q ?Z } => { ?X :found ?Z } .',
      ];
      for (let i = 0; i < 150; i++) {
        lines.push(`:x${i} a :T1 .`, `:y${i} a :T2 .`, `:z${i} a :T3 .`);
      }
      // The two answers.
      lines.push(':x7 :p :y3 .', ':y3 :q :z9 .', ':x8 :p :y4 .', ':y4 :q :z2 .');
      // One decoy per type atom: a complete :p/:q chain whose endpoint lacks the
      // type, so dropping any one of the three atoms shows up as an extra answer.
      lines.push(':xBad :p :y5 .', ':y5 :q :z5 .');
      lines.push(':x6 :p :yBad .', ':yBad :q :z6 .');
      lines.push(':x1 :p :y1 .', ':y1 :q :zBad .');
      return lines.join('\n');
    })(),
    check(out) {
      const s = String(out);
      const found = (s.match(/:found/g) || []).length;
      assert.equal(found, 2, `expected exactly 2 :found facts, got ${found} in:\n${s}`);
      assert.match(s, /:x7\s+:found\s+:z9\s*\./);
      assert.match(s, /:x8\s+:found\s+:z2\s*\./);
    },
  },
  {
    name: '00x a cheap body keeps its written evaluation order',
    opt: { proofComments: false },
    input: (() => {
      const lines = ['@prefix : <http://example.org/> .'];
      // :a is written first and is the least selective atom, so a cost-blind
      // reordering would start from :b instead and find :w2 before :w1.
      for (let i = 0; i < 100; i++) lines.push(`:pad${i} :a :nowhere .`);
      lines.push(':w1 :a :p1 .', ':w2 :a :p2 .');
      lines.push(':p2 :b :q2 .', ':p1 :b :q1 .');
      lines.push(':q1 :c :out1 .', ':q2 :c :out2 .');
      lines.push('{ ?W :a ?X . ?X :b ?Y . ?Y :c ?Z } => { ?W :found ?Z } .');
      return lines.join('\n');
    })(),
    check(out) {
      const order = String(out).split('\n').filter((l) => l.includes(':found'));
      assert.equal(order.length, 2, `expected 2 derivations, got:\n${out}`);
      assert.match(order[0], /:w1\s+:found\s+:out1\s*\./);
      assert.match(order[1], /:w2\s+:found\s+:out2\s*\./);
    },
  },
  {
    name: '00 parsing untyped literal ^^',
    opt: { proofComments: false },
    input: `
  @prefix : <http://example.org/> .
  @prefix log: <http://www.w3.org/2000/10/swap/log#>.

  { ?s :p ?o } => { ?s log:outputString ?o } .
  :s :p "^^" .
  `,
    check(out) {
      assert.equal(String(out).trimEnd(), '^^');
    },
  },
  {
    name: '00b parsing typed literal ^^',
    opt: { proofComments: false },
    input: `
  @prefix : <http://example.org/> .
  @prefix log: <http://www.w3.org/2000/10/swap/log#>.
  @prefix xsd: <http://www.w3.org/2001/XMLSchema#>.

  { ?s :p ?o } => { ?s log:outputString ?o } .
  :s :p "^^"^^xsd:string .
  `,
    check(out) {
      assert.equal(String(out).trimEnd(), '^^');
    },
  },
  {
    name: '00c quoted string containing typed literal syntax remains plain string',
    opt: { proofComments: false },
    input: `
@prefix : <http://example.org/>.

:s :p """
@prefix : <http://example.org/>.
@prefix xsd: <http://www.w3.org/2001/XMLSchema#>.

:Let :param \"2023-04-01T18:06:04Z\"^^xsd:dateTime .
""".

{
  :s :p ?O.
}
=>
{
  :test :is ?O.
}.
`,
    expect: [/^:test\s+:is\s+/m],
    notExpect: [/\^\^<xsd:dateTime/],
    check(out) {
      assert.match(out, /\\"2023-04-01T18:06:04Z\\"\^\^xsd:dateTime \./);
    },
  },
  {
    name: '00d math comparison accepts xsd:dateTimeStamp with xsd:dateTime',
    opt: { proofComments: false },
    input: `
@prefix : <http://example.org/> .
@prefix math: <http://www.w3.org/2000/10/swap/math#> .
@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .

{
  "2026-05-30T00:00:00Z"^^xsd:dateTimeStamp math:notGreaterThan "2027-02-12T00:00:00Z"^^xsd:dateTime .
}
=>
{
  :mixedDateTimeStampCompare :is true .
}.

{
  "2026-05-30T00:00:00Z"^^xsd:dateTimeStamp math:notGreaterThan "2026-05-30T00:00:00Z"^^xsd:dateTimeStamp .
}
=>
{
  :sameDateTimeStampCompare :is true .
}.
`,
    expect: [
      /:mixedDateTimeStampCompare\s+:is\s+true\s*\./,
      /:sameDateTimeStampCompare\s+:is\s+true\s*\./,
    ],
  },
  {
    name: '01 forward rule: p -> q',
    opt: { proofComments: false },
    input: `
{ ${U('s')} ${U('p')} ${U('o')}. } => { ${U('s')} ${U('q')} ${U('o')}. }.
${U('s')} ${U('p')} ${U('o')}.
`,
    expect: [new RegExp(`${EX}s>\\s+<${EX}q>\\s+<${EX}o>\\s*\\.`)],
  },
  {
    name: '02 two-step: p -> q -> r',
    opt: { proofComments: false },
    input: `
{ ${U('s')} ${U('p')} ${U('o')}. } => { ${U('s')} ${U('q')} ${U('o')}. }.
{ ${U('s')} ${U('q')} ${U('o')}. } => { ${U('s')} ${U('r')} ${U('o')}. }.
${U('s')} ${U('p')} ${U('o')}.
`,
    expect: [new RegExp(`${EX}s>\\s+<${EX}r>\\s+<${EX}o>\\s*\\.`)],
  },
  {
    name: '03 join antecedents: (x p y & y p z) -> (x p2 z)',
    opt: { proofComments: false },
    input: `
{ ?x ${U('p')} ?y. ?y ${U('p')} ?z. } => { ?x ${U('p2')} ?z. }.
${U('a')} ${U('p')} ${U('b')}.
${U('b')} ${U('p')} ${U('c')}.
`,
    expect: [new RegExp(`${EX}a>\\s+<${EX}p2>\\s+<${EX}c>\\s*\\.`)],
  },
  {
    name: '04 inverse relation: (x p y) -> (y invp x)',
    opt: { proofComments: false },
    input: `
{ ?x ${U('p')} ?y. } => { ?y ${U('invp')} ?x. }.
${U('alice')} ${U('p')} ${U('bob')}.
`,
    expect: [new RegExp(`${EX}bob>\\s+<${EX}invp>\\s+<${EX}alice>\\s*\\.`)],
  },
  {
    name: '05 subclass rule: type + sub -> inferred type (two-level chain)',
    opt: { proofComments: false },
    input: `
${U('Human')} ${U('sub')} ${U('Mortal')}.
${U('Mortal')} ${U('sub')} ${U('Being')}.
${U('Socrates')} ${U('type')} ${U('Human')}.

{ ?s ${U('type')} ?a. ?a ${U('sub')} ?b } => { ?s ${U('type')} ?b }.
`,
    expect: [
      new RegExp(`${EX}Socrates>\\s+<${EX}type>\\s+<${EX}Mortal>\\s*\\.`),
      new RegExp(`${EX}Socrates>\\s+<${EX}type>\\s+<${EX}Being>\\s*\\.`),
    ],
  },
  {
    name: '06 transitive closure: sub is transitive',
    opt: { proofComments: false },
    input: `
${U('A')} ${U('sub')} ${U('B')}.
${U('B')} ${U('sub')} ${U('C')}.

{ ?a ${U('sub')} ?b. ?b ${U('sub')} ?c } => { ?a ${U('sub')} ?c }.
`,
    expect: [new RegExp(`${EX}A>\\s+<${EX}sub>\\s+<${EX}C>\\s*\\.`)],
  },
  {
    name: '07 symmetric: knows is symmetric',
    opt: { proofComments: false },
    input: `
{ ?x ${U('knows')} ?y } => { ?y ${U('knows')} ?x }.
${U('a')} ${U('knows')} ${U('b')}.
`,
    expect: [new RegExp(`${EX}b>\\s+<${EX}knows>\\s+<${EX}a>\\s*\\.`)],
  },
  {
    name: '08 recursion: ancestor from parent (2 steps)',
    opt: { proofComments: false },
    input: `
${U('a')} ${U('parent')} ${U('b')}.
${U('b')} ${U('parent')} ${U('c')}.

{ ?x ${U('parent')} ?y } => { ?x ${U('ancestor')} ?y }.
{ ?x ${U('parent')} ?y. ?y ${U('ancestor')} ?z } => { ?x ${U('ancestor')} ?z }.
`,
    expect: [new RegExp(`${EX}a>\\s+<${EX}ancestor>\\s+<${EX}c>\\s*\\.`)],
  },
  {
    name: '09 literals preserved: age -> hasAge',
    opt: { proofComments: false },
    input: `
{ ?s ${U('age')} ?n } => { ?s ${U('hasAge')} ?n }.
${U('x')} ${U('age')} "42".
`,
    expect: [new RegExp(`${EX}x>\\s+<${EX}hasAge>\\s+"42"\\s*\\.`)],
  },
  {
    name: '10 API option: opt can be an args array',
    opt: ['--no-proof-comments'],
    input: `
{ ${U('s')} ${U('p')} ${U('o')}. } => { ${U('s')} ${U('q')} ${U('o')}. }.
${U('s')} ${U('p')} ${U('o')}.
`,
    expect: [new RegExp(`${EX}s>\\s+<${EX}q>\\s+<${EX}o>\\s*\\.`)],
    notExpect: [/pe:rule/m],
  },
  {
    name: '11 negative entailment: rule derives false (expect exit 65 => throws)',
    opt: { proofComments: false },
    input: `
{ ${U('a')} ${U('p')} ${U('b')}. } => false.
${U('a')} ${U('p')} ${U('b')}.
`,
    expectErrorCode: 65,
  },
  {
    name: '12 invalid syntax should throw (non-zero exit)',
    opt: { proofComments: false },
    input: `
@prefix :  # missing dot on purpose
: s :p :o .
`,
    expectError: true,
  },
  {
    name: '12b invalid syntax: prefix names cannot end with a dot',
    opt: { proofComments: false },
    input: `
@prefix : <http://example.org/> .
@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .
@prefix bad.: <http://bad-example.org/> .

bad.:example a bad.:Person.

{
    ?X a <http://bad-example.org/Person>.
}
=>
{
    :result :has :crash-syntax-1.
}.

{} => {
    :test :contains :crash-syntax-1.
}.

{
    :result :has :crash-syntax-1.
}
=>
{
    :test :is false.
}.
`,
    expectError: true,
  },
  {
    name: '12c invalid syntax: unpaired high surrogate in string literal should throw',
    opt: { proofComments: false },
    input: String.raw`
@prefix : <http://example.org/> .
@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .

:subject :predicate "\uD800" .

{
    :subject :predicate ?X.
}
=>
{
    :result :has :crash-syntax-2.
}.

{} => {
    :test :contains :crash-syntax-2.
}.

{
    :result :has :crash-syntax-2.
}
=>
{
    :test :is false.
}.
`,
    expectError: true,
  },
  {
    name: '12d invalid syntax: unpaired low surrogate in string literal should throw',
    opt: { proofComments: false },
    input: String.raw`
@prefix : <http://example.org/> .
@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .

:subject :predicate "\uDFFF" .

{
    :subject :predicate ?X.
}
=>
{
    :result :has :crash-syntax-3.
}.

{} => {
    :test :contains :crash-syntax-3.
}.

{
    :result :has :crash-syntax-3.
}
=>
{
    :test :is false.
}.
`,
    expectError: true,
  },
  {
    name: '12e invalid syntax: NUL in string literal should throw',
    opt: { proofComments: false },
    input: String.raw`
@prefix : <http://example.org/> .
@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .

:subject :predicate "hello\u0000world".

{
    :subject :predicate ?X.
}
=>
{
    :result :has :crash-syntax-4.
}.

{} => {
    :test :contains :crash-syntax-4.
}.

{
    :result :has :crash-syntax-4.
}
=>
{
    :test :is false.
}.
`,
    expectError: true,
  },
  {
    name: '12f invalid syntax: surrogate pair encoded as two \\u escapes should throw',
    opt: { proofComments: false },
    input: String.raw`
@prefix : <http://example.org/> .
@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .

:subject :predicate "\uD800\uDC00" .

{
    :subject :predicate ?X.
}
=>
{
    :result :has :crash-syntax-5.
}.

{} => {
    :test :contains :crash-syntax-5.
}.

{
    :result :has :crash-syntax-5.
}
=>
{
    :test :is false.
}.
`,
    expectError: true,
  },
  {
    name: '12g invalid syntax: XML-forbidden noncharacters in string literal should throw',
    opt: { proofComments: false },
    input: String.raw`
@prefix : <http://example.org/> .
@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .

:subject :predicate "\uFFFF" .
:subject :predicate "\uFFFE" .

{
    :subject :predicate ?X.
}
=>
{
    :result :has :crash-syntax-6.
}.

{} => {
    :test :contains :crash-syntax-6.
}.

{
    :result :has :crash-syntax-6.
}
=>
{
    :test :is false.
}.
`,
    expectError: true,
  },
  {
    name: '12h invalid syntax: space is not allowed inside IRIREF',
    opt: { proofComments: false },
    input: `
@prefix : <http://example.org/> .
@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .

<http://bad example.org/> a :BadExample.

{
    :subject :predicate ?X.
}
=>
{
    :result :has :crash-syntax-7.
}.

{} => {
    :test :contains :crash-syntax-7.
}.

{
    :result :has :crash-syntax-7.
}
=>
{
    :test :is false.
}.
`,
    expectError: true,
  },
  {
    name: '12i invalid syntax: UCHAR escape is not allowed inside IRIREF',
    opt: { proofComments: false },
    input: String.raw`
@prefix : <http://example.org/> .
@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .

<http://bad\u0020example.org/> a :BadExample.

{
    :subject :predicate ?X.
}
=>
{
    :result :has :crash-syntax-8.
}.

{} => {
    :test :contains :crash-syntax-8.
}.

{
    :result :has :crash-syntax-8.
}
=>
{
    :test :is false.
}.
`,
    expectError: true,
  },
  {
    name: '12j invalid syntax: control characters are not allowed inside IRIREF',
    opt: { proofComments: false },
    input: `
@prefix : <http://example.org/> .
@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .

<http://badexample.org> :foo <http://example.org/> .

{
    :subject :predicate ?X.
}
=>
{
    :result :has :crash-syntax-9.
}.

{} => {
    :test :contains :crash-syntax-9.
}.

{
    :result :has :crash-syntax-9.
}
=>
{
    :test :is false.
}.
`,
    expectError: true,
  },
  {
    name: '12k invalid syntax: control-character UCHAR is not allowed inside IRIREF',
    opt: { proofComments: false },
    input: String.raw`
@prefix : <http://example.org/> .
@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .

<http://bad\u0007example.org> :foo <http://example.org/> .

{
    :subject :predicate ?X.
}
=>
{
    :result :has :crash-syntax-10.
}.

{} => {
    :test :contains :crash-syntax-10.
}.

{
    :result :has :crash-syntax-10.
}
=>
{
    :test :is false.
}.
`,
    expectError: true,
  },
  {
    name: '12k2 invalid syntax: raw newline in short string literal should throw',
    opt: { proofComments: false },
    input: `
@prefix : <http://example.org/> .
@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .

:my :value "
123".

{
    :my :value "\n123".
}
=>
{
    :result :has :crash-syntax-11.
}.

{} => {
    :test :contains :crash-syntax-11.
}.

{
    :result :has :crash-syntax-11.
}
=>
{
    :test :is false.
}.
`,
    expectError: true,
  },
  {
    name: '12k3 invalid syntax: repeated dots in numeric-looking literal should throw',
    opt: { proofComments: false },
    input: `
@prefix : <http://example.org/> .
@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .

:my :value 1.2.3.4.5.

{
    :my :value 1.2.3.4.5.
}
=>
{
    :result :has :crash-syntax-12.
}.

{} => {
    :test :contains :crash-syntax-12.
}.

{
    :result :has :crash-syntax-12.
}
=>
{
    :test :is false.
}.
`,
    expectError: true,
  },
  {
    name: '12k4 success literal: signed integer shorthand parses',
    opt: { proofComments: false },
    input: `
@prefix : <http://example.org/> .
@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .

:my :value +42.

{
    :my :value +42.
}
=>
{
    :result :has :success-literal-32.
}.

{} => {
    :test :contains :success-literal-32.
}.

{
    :result :has :success-literal-32.
}
=>
{
    :test :is true.
}.
`,
    expect: [/:result\s+:has\s+:success-literal-32\s*\./, /:test\s+:is\s+true\s*\./],
  },
  {
    name: '12k5 success literal: leading-dot decimal shorthand parses',
    opt: { proofComments: false },
    input: `
@prefix : <http://example.org/> .
@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .

:my :value .5.

{
    :my :value .5.
}
=>
{
    :result :has :success-literal-33.
}.

{} => {
    :test :contains :success-literal-33.
}.

{
    :result :has :success-literal-33.
}
=>
{
    :test :is true.
}.
`,
    expect: [/:result\s+:has\s+:success-literal-33\s*\./, /:test\s+:is\s+true\s*\./],
  },

  {
    name: '12k6 success literal: decimal doubles with omitted fractional digits parse',
    opt: { proofComments: false },
    input: `
@prefix : <http://example.org/> .
@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .

:my :value1 4.e2.
:my :value2 3.e-2.
:my :value3 2.e+2.
:my :value4 1.e001.

{
    :my :value1 4.e2.
    :my :value2 3.e-2.
    :my :value3 2.e+2.
    :my :value4 1.e001.
}
=>
{
    :result :has :success-literal-34.
}.

{} => {
    :test :contains :success-literal-34.
}.

{
    :result :has :success-literal-34.
}
=>
{
    :test :is true.
}.
`,
    expect: [/:result\s+:has\s+:success-literal-34\s*\./, /:test\s+:is\s+true\s*\./],
  },
  {
    name: '12k7 success literal: repeated semicolon separators parse',
    opt: { proofComments: false },
    input: `
@prefix : <http://example.org/> .
@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .

:s :p :o ;;;;;;; .

{
    :s :p :o .
}
=>
{
    :result :has :success-literal-35.
}.

{} => {
    :test :contains :success-literal-35.
}.

{
    :result :has :success-literal-35.
}
=>
{
    :test :is true.
}.
`,
    expect: [/:result\s+:has\s+:success-literal-35\s*\./, /:test\s+:is\s+true\s*\./],
  },

  {
    name: '12l regression: IRIREF \\u escape decodes before log:uri comparison (mismatch stays falsey)',
    opt: { proofComments: false },
    input: String.raw`
@prefix : <http://example.org/> .
@prefix log: <http://www.w3.org/2000/10/swap/log#> .
@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .
@prefix rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> .
@base <http://example.org/>.

{
    <http://example.org/\u0041> log:uri "http://example.org/\\u0041".
}
=>
{
    :result :has :fail-literal-1.
}.

{ } => {
    :test :contains :fail-literal-1.
}.
`,
    expect: [/:(?:test)\s+:(?:contains)\s+:(?:fail-literal-1)\s*\./],
    notExpect: [/:(?:result)\s+:(?:has)\s+:(?:fail-literal-1)\s*\./, /:(?:test)\s+:(?:is)\s+true\s*\./],
  },
  {
    name: '12m regression: IRIREF \\u escape matches plain-A literal via log:uri',
    opt: { proofComments: false },
    input: String.raw`
@prefix : <http://example.org/> .
@prefix log: <http://www.w3.org/2000/10/swap/log#> .
@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .
@prefix rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> .
@base <http://example.org/>.

{
    <http://example.org/\u0041> log:uri "http://example.org/A".
}
=>
{
    :result :has :success-literal-5.
}.

{ } => {
    :test :contains :success-literal-5.
}.

{
    :result :has :success-literal-5.
}
=>
{
    :test :is true.
}.
`,
    expect: [
      /:(?:result)\s+:(?:has)\s+:(?:success-literal-5)\s*\./,
      /:(?:test)\s+:(?:contains)\s+:(?:success-literal-5)\s*\./,
      /:(?:test)\s+:(?:is)\s+true\s*\./,
    ],
  },
  {
    name: '12n regression: IRIREF \\u escape matches decoded literal escape via log:uri',
    opt: { proofComments: false },
    input: String.raw`
@prefix : <http://example.org/> .
@prefix log: <http://www.w3.org/2000/10/swap/log#> .
@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .
@prefix rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> .
@base <http://example.org/>.

{
    <http://example.org/\u0041> log:uri "http://example.org/\u0041".
}
=>
{
    :result :has :success-literal-6.
}.

{ } => {
    :test :contains :success-literal-6.
}.

{
    :result :has :success-literal-6.
}
=>
{
    :test :is true.
}.
`,
    expect: [
      /:(?:result)\s+:(?:has)\s+:(?:success-literal-6)\s*\./,
      /:(?:test)\s+:(?:contains)\s+:(?:success-literal-6)\s*\./,
      /:(?:test)\s+:(?:is)\s+true\s*\./,
    ],
  },
  {
    name: '13 heavier recursion: ancestor closure over 15 links',
    opt: { proofComments: false, maxBuffer: 200 * 1024 * 1024 },
    input: parentChainN3(15),
    expect: [
      new RegExp(`${EX}n0>\\s+<${EX}ancestor>\\s+<${EX}n15>\\s*\\.`),
      new RegExp(`${EX}n3>\\s+<${EX}ancestor>\\s+<${EX}n12>\\s*\\.`),
    ],
  },
  {
    name: '14 heavier taxonomy: 60-step subclass chain',
    opt: { proofComments: false, maxBuffer: 200 * 1024 * 1024 },
    input: subclassChainN3(60),
    expect: [new RegExp(`${EX}x>\\s+<${EX}type>\\s+<${EX}C61>\\s*\\.`)],
  },
  {
    name: '15 heavier chaining: 40-step predicate rewrite chain',
    opt: { proofComments: false, maxBuffer: 200 * 1024 * 1024 },
    input: ruleChainN3(40),
    expect: [new RegExp(`${EX}s>\\s+<${EX}p40>\\s+<${EX}o>\\s*\\.`)],
  },
  {
    name: '16 heavier recursion: binary tree ancestor closure (depth 4)',
    opt: { proofComments: false, maxBuffer: 200 * 1024 * 1024 },
    input: binaryTreeParentN3(4),
    expect: [
      new RegExp(`${EX}t0>\\s+<${EX}ancestor>\\s+<${EX}t30>\\s*\\.`),
      new RegExp(`${EX}t1>\\s+<${EX}ancestor>\\s+<${EX}t22>\\s*\\.`),
    ],
  },
  {
    name: '17 heavier reachability: branching graph reach closure',
    opt: { proofComments: false, maxBuffer: 200 * 1024 * 1024 },
    input: reachabilityGraphN3(12),
    expect: [
      new RegExp(`${EX}g0>\\s+<${EX}reach>\\s+<${EX}g12>\\s*\\.`),
      new RegExp(`${EX}g2>\\s+<${EX}reach>\\s+<${EX}g10>\\s*\\.`),
    ],
  },
  {
    name: '18 heavier taxonomy: diamond subclass inference',
    opt: { proofComments: false },
    input: diamondSubclassN3(),
    expect: [new RegExp(`${EX}x>\\s+<${EX}type>\\s+<${EX}D>\\s*\\.`)],
  },
  {
    name: '19 heavier join: 3-hop path rule over a chain of 25 edges',
    opt: { proofComments: false, maxBuffer: 200 * 1024 * 1024 },
    input: join3HopN3(25),
    expect: [
      new RegExp(`${EX}j0>\\s+<${EX}p3>\\s+<${EX}j3>\\s*\\.`),
      new RegExp(`${EX}j10>\\s+<${EX}p3>\\s+<${EX}j13>\\s*\\.`),
      new RegExp(`${EX}j20>\\s+<${EX}p3>\\s+<${EX}j23>\\s*\\.`),
    ],
  },
  {
    name: '20 heavier branching: p produces q and r, then q+r produces qr',
    opt: { proofComments: false },
    input: ruleBranchJoinN3(),
    expect: [new RegExp(`${EX}s>\\s+<${EX}qr>\\s+<${EX}o>\\s*\\.`)],
  },
  {
    name: '21 heavier equivalence: sameAs propagation (with symmetric sameAs)',
    opt: { proofComments: false },
    input: sameAsN3(),
    expect: [
      new RegExp(`${EX}b>\\s+<${EX}p>\\s+<${EX}o>\\s*\\.`),
      new RegExp(`${EX}b>\\s+<${EX}sameAs>\\s+<${EX}a>\\s*\\.`),
    ],
  },
  {
    name: '22 heavier closure: transitive property via generic rule',
    opt: { proofComments: false },
    input: `
${U('a')} ${U('sub')} ${U('b')}.
${U('b')} ${U('sub')} ${U('c')}.
${U('c')} ${U('sub')} ${U('d')}.
${U('d')} ${U('sub')} ${U('e')}.
${transitiveClosureN3('sub')}
`,
    expect: [
      new RegExp(`${EX}a>\\s+<${EX}sub>\\s+<${EX}e>\\s*\\.`),
      new RegExp(`${EX}b>\\s+<${EX}sub>\\s+<${EX}d>\\s*\\.`),
    ],
  },
  {
    name: '23 heavier social: symmetric + reachFriend closure',
    opt: { proofComments: false, maxBuffer: 200 * 1024 * 1024 },
    input: symmetricTransitiveN3(),
    expect: [
      new RegExp(`${EX}a>\\s+<${EX}reachFriend>\\s+<${EX}d>\\s*\\.`),
      new RegExp(`${EX}d>\\s+<${EX}reachFriend>\\s+<${EX}a>\\s*\\.`),
    ],
  },
  {
    name: '24 heavier volume: 400 facts, simple rewrite rule p -> q',
    opt: { proofComments: false, maxBuffer: 200 * 1024 * 1024 },
    input: bigFactsN3(400),
    expect: [
      new RegExp(`${EX}x>\\s+<${EX}q>\\s+<${EX}o0>\\s*\\.`),
      new RegExp(`${EX}x>\\s+<${EX}q>\\s+<${EX}o399>\\s*\\.`),
    ],
  },
  {
    name: '25 heavier negative entailment: batch + forbidden => false (expect exit 65)',
    opt: { proofComments: false, maxBuffer: 200 * 1024 * 1024 },
    input: negativeEntailmentBatchN3(200),
    expectErrorCode: 65,
  },
  {
    name: '26 sanity: no rules => no newly derived facts',
    opt: { proofComments: false },
    input: `
${U('a')} ${U('p')} ${U('b')}.
`,
    expect: [/^\s*$/],
  },
  {
    name: '27 regression: backward rule (<=) can satisfy a forward rule premise',
    opt: { proofComments: false },
    input: `
${U('a')} ${U('p')} ${U('b')}.

{ ${U('a')} ${U('q')} ${U('b')}. } <= { ${U('a')} ${U('p')} ${U('b')}. }.
{ ${U('a')} ${U('q')} ${U('b')}. } => { ${U('a')} ${U('r')} ${U('b')}. }.
`,
    expect: [new RegExp(`${EX}a>\\s+<${EX}r>\\s+<${EX}b>\\s*\\.`)],
  },
  {
    name: '28 regression: top-level log:implies behaves like a forward rule',
    opt: { proofComments: false },
    input: `
@prefix log: <http://www.w3.org/2000/10/swap/log#> .

{ ${U('a')} ${U('p')} ${U('b')}. } log:implies { ${U('a')} ${U('q')} ${U('b')}. }.
${U('a')} ${U('p')} ${U('b')}.
`,
    expect: [new RegExp(`${EX}a>\\s+<${EX}q>\\s+<${EX}b>\\s*\\.`)],
  },
  {
    name: '29 regression: derived log:implies becomes a live rule during reasoning',
    opt: { proofComments: false },
    input: `
@prefix log: <http://www.w3.org/2000/10/swap/log#> .

{ ${U('a')} ${U('trigger')} ${U('go')}. }
  =>
{ { ${U('a')} ${U('p')} ${U('b')}. } log:implies { ${U('a')} ${U('q2')} ${U('b')}. }. }.

${U('a')} ${U('trigger')} ${U('go')}.
${U('a')} ${U('p')} ${U('b')}.
`,
    expect: [new RegExp(`${EX}a>\\s+<${EX}q2>\\s+<${EX}b>\\s*\\.`)],
  },
  {
    name: '30 sanity: proof:true enables N3 proof explanations',
    opt: { proof: true },
    input: `
{ ${U('s')} ${U('p')} ${U('o')}. } => { ${U('s')} ${U('q')} ${U('o')}. }.
${U('s')} ${U('p')} ${U('o')}.
`,
    expect: [/pe:rule/m, /pe:fact/m, new RegExp(`${EX}s>\\s+<${EX}q>\\s+<${EX}o>\\s*\\.`)],
  },
  {
    name: '31 sanity: default output has no proof explanations',
    opt: ['-n'],
    input: `
{ ${U('s')} ${U('p')} ${U('o')}. } => { ${U('s')} ${U('q')} ${U('o')}. }.
${U('s')} ${U('p')} ${U('o')}.
`,
    expect: [new RegExp(`${EX}s>\\s+<${EX}q>\\s+<${EX}o>\\s*\\.`)],
    notExpect: [/pe:rule/m],
  },

  // -------------------------
  // Added sanity/regression tests
  // -------------------------

  {
    name: '32 sanity: variable rule fires for multiple matching facts',
    opt: { proofComments: false },
    input: `
${U('a')} ${U('p')} ${U('b')}.
${U('c')} ${U('p')} ${U('d')}.

{ ?s ${U('p')} ?o. } => { ?s ${U('q')} ?o. }.
`,
    expect: [
      new RegExp(`${EX}a>\\s+<${EX}q>\\s+<${EX}b>\\s*\\.`),
      new RegExp(`${EX}c>\\s+<${EX}q>\\s+<${EX}d>\\s*\\.`),
    ],
  },

  {
    name: '33 regression: mutual cycle does not echo already-known facts',
    opt: { proofComments: false },
    input: `
${U('s')} ${U('p')} ${U('o')}.

{ ?x ${U('p')} ?y. } => { ?x ${U('q')} ?y. }.
{ ?x ${U('q')} ?y. } => { ?x ${U('p')} ?y. }.
`,
    expect: [new RegExp(`${EX}s>\\s+<${EX}q>\\s+<${EX}o>\\s*\\.`)],
    notExpect: [new RegExp(`${EX}s>\\s+<${EX}p>\\s+<${EX}o>\\s*\\.`)],
  },

  {
    name: '34 sanity: rule that reproduces same triple produces no output',
    opt: { proofComments: false },
    input: `
${U('s')} ${U('p')} ${U('o')}.
{ ${U('s')} ${U('p')} ${U('o')}. } => { ${U('s')} ${U('p')} ${U('o')}. }.
`,
    expect: [/^\s*$/],
  },

  {
    name: '35 regression: fuse from derived fact',
    opt: { proofComments: false },
    input: `
${U('a')} ${U('p')} ${U('b')}.

{ ${U('a')} ${U('p')} ${U('b')}. } => { ${U('a')} ${U('q')} ${U('b')}. }.
{ ${U('a')} ${U('q')} ${U('b')}. } => false.
`,
    expectErrorCode: 65,
  },

  {
    name: '36 sanity: multiple consequents in one rule',
    opt: { proofComments: false },
    input: `
${U('s')} ${U('p')} ${U('o')}.

{ ${U('s')} ${U('p')} ${U('o')}. } => { ${U('s')} ${U('q')} ${U('o')}. ${U('s')} ${U('r')} ${U('o')}. }.
`,
    expect: [
      new RegExp(`${EX}s>\\s+<${EX}q>\\s+<${EX}o>\\s*\\.`),
      new RegExp(`${EX}s>\\s+<${EX}r>\\s+<${EX}o>\\s*\\.`),
    ],
  },

  {
    name: '37 regression: backward chaining can chain (<= then <= then =>)',
    opt: { proofComments: false },
    input: `
${U('a')} ${U('p')} ${U('b')}.

{ ${U('a')} ${U('q')} ${U('b')}. } <= { ${U('a')} ${U('p')} ${U('b')}. }.
{ ${U('a')} ${U('r')} ${U('b')}. } <= { ${U('a')} ${U('q')} ${U('b')}. }.
{ ${U('a')} ${U('r')} ${U('b')}. } => { ${U('a')} ${U('s')} ${U('b')}. }.
`,
    expect: [new RegExp(`${EX}a>\\s+<${EX}s>\\s+<${EX}b>\\s*\\.`)],
  },

  {
    name: '38 regression: backward rule body can require multiple facts',
    opt: { proofComments: false },
    input: `
${U('a')} ${U('p')} ${U('b')}.
${U('a')} ${U('p2')} ${U('b')}.

{ ${U('a')} ${U('q')} ${U('b')}. } <= { ${U('a')} ${U('p')} ${U('b')}. ${U('a')} ${U('p2')} ${U('b')}. }.
{ ${U('a')} ${U('q')} ${U('b')}. } => { ${U('a')} ${U('r')} ${U('b')}. }.
`,
    expect: [new RegExp(`${EX}a>\\s+<${EX}r>\\s+<${EX}b>\\s*\\.`)],
  },

  {
    name: '39 sanity: backward rule fails when a required fact is missing',
    opt: { proofComments: false },
    input: `
${U('a')} ${U('p')} ${U('b')}.

{ ${U('a')} ${U('q')} ${U('b')}. } <= { ${U('a')} ${U('p')} ${U('b')}. ${U('a')} ${U('p2')} ${U('b')}. }.
{ ${U('a')} ${U('q')} ${U('b')}. } => { ${U('a')} ${U('r')} ${U('b')}. }.
`,
    expect: [/^\s*$/],
  },

  {
    name: '40 sanity: comments and whitespace are tolerated',
    opt: { proofComments: false },
    input: `
# leading comment
{ ${U('s')} ${U('p')} ${U('o')}. } => { ${U('s')} ${U('q')} ${U('o')}. }.  # trailing comment

${U('s')} ${U('p')} ${U('o')}. # another trailing comment
`,
    expect: [new RegExp(`${EX}s>\\s+<${EX}q>\\s+<${EX}o>\\s*\\.`)],
  },

  {
    name: '41 stability: diamond subclass derives D only once',
    opt: { proofComments: false },
    input: diamondSubclassN3(),
    expect: [new RegExp(`${EX}x>\\s+<${EX}type>\\s+<${EX}D>\\s*\\.`)],
    // and ensure it doesn't print the same derived triple twice via the two paths
    check(out) {
      const reD = new RegExp(`${EX}x>\\s+<${EX}type>\\s+<${EX}D>\\s*\\.`, 'm');
      mustOccurExactly(out, reD, 1, 'diamond subclass should not duplicate x type D');
    },
  },

  {
    name: '42 literals: language tags are accepted and preserved',
    opt: { proofComments: false },
    input: ` { ?s ${U('p')} ?o } => { ?s ${U('q')} ?o }. ${U('s')} ${U('p')} "colour"@en-GB.`,
    expect: [new RegExp(`${EX}s>\\s+<${EX}q>\\s+"colour"@en-GB\\s*\\.`)],
  },

  {
    name: '43 literals: long """...""" strings are accepted (with lang tag)',
    opt: { proofComments: false },
    input: ` { ?s ${U('p')} ?o } => { ?s ${U('q')} ?o }. ${U('s')} ${U('p')} """Hello
world"""@en.`,
    expect: [new RegExp(`${EX}s>\\s+<${EX}q>\\s+(?:"""Hello[\\s\\S]*?world"""@en|"Hello\\\\nworld"@en)\\s*\\.`)],
  },

  {
    name: '44 syntax: "<-" in predicate position swaps subject and object',
    opt: { proofComments: false },
    input: ` { ?s ${U('p')} ?o } => { ?s ${U('q')} ?o }.
${U('a')} <-${U('p')} ${U('b')}.`,
    expect: [new RegExp(`${EX}b>\\s+<${EX}q>\\s+<${EX}a>\\s*\\.`)],
  },

  {
    name: '45 syntax: "<-" works inside blank node property lists ([ ... ])',
    opt: { proofComments: false },
    input: ` ${U('s')} ${U('p')} [ <-${U('r')} ${U('o')} ].
{ ${U('o')} ${U('r')} ?x } => { ?x ${U('q')} ${U('k')} }.`,
    expect: [new RegExp(`_:b1\\s+<${EX}q>\\s+<${EX}k>\\s*\\.`)],
  },

  {
    name: '46 syntax: N3 resource paths (! / ^) expand to blank-node triples (forward chain)',
    opt: { proofComments: false },
    input: ` ${U('joe')}!${U('hasAddress')}!${U('hasCity')} ${U('name')} "Metropolis".
{ ${U('joe')} ${U('hasAddress')} ?a } => { ?a ${U('q')} "addr" }.
{ ?a ${U('hasCity')} ?c } => { ?c ${U('q')} "city" }.
`,
    expect: [new RegExp(`_:b1\\s+<${EX}q>\\s+"addr"\\s*\\.`), new RegExp(`_:b2\\s+<${EX}q>\\s+"city"\\s*\\.`)],
  },

  {
    name: '47 syntax: N3 resource paths support reverse steps (^) in the chain',
    opt: { proofComments: false },
    input: ` ${U('joe')}!${U('hasMother')}^${U('hasMother')} ${U('knows')} ${U('someone')}.
{ ?sib ${U('hasMother')} ?mom. ${U('joe')} ${U('hasMother')} ?mom } => { ?sib ${U('q')} ${U('joe')} }.
`,
    expect: [new RegExp(`_:b2\\s+<${EX}q>\\s+<${EX}joe>\\s*\\.`)],
  },

  {
    name: '48 rdf:first: works on list terms (alias of list:first)',
    opt: { proofComments: false },
    input: ` { ( ${U('a')} ${U('b')} ${U('c')} ) rdf:first ?x. } => { ${U('s')} ${U('first')} ?x. }.
`,
    expect: [new RegExp(`${EX}s>\\s+<${EX}first>\\s+<${EX}a>\\s*\\.`)],
  },

  {
    name: '49 rdf:rest: works on list terms (alias of list:rest)',
    opt: { proofComments: false },
    input: ` { ( ${U('a')} ${U('b')} ${U('c')} ) rdf:rest ?r. ?r rdf:first ?y. } => { ${U('s')} ${U('second')} ?y. }.
`,
    expect: [new RegExp(`${EX}s>\\s+<${EX}second>\\s+<${EX}b>\\s*\\.`)],
  },

  {
    name: '49b rdf:nil matches empty list in rdf:rest (issue #7)',
    opt: { proofComments: false },
    input: `@prefix rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#>.

${U('o1')} ${U('path')} (${U('c')} ${U('d')}).

{ ?o ${U('path')} ?path. } => { ?path rdf:type ${U('P')}. }.
{ ?p1 rdf:type ${U('P')}. ?p1 rdf:rest ?p2. } => { ?p2 rdf:type ${U('P')}. }.

# query1 uses ()
{ ?p rdf:type ${U('P')}. ?p rdf:rest (). } => { ${U('result')} ${U('query1')} (?p). }.
# query2 uses rdf:nil
{ ?p rdf:type ${U('P')}. ?p rdf:rest rdf:nil. } => { ${U('result')} ${U('query2')} (?p). }.
`,
    expect: [
      new RegExp(`${EX}result>\\s+<${EX}query1>\\s+\\(\\(\\s*<${EX}d>\\s*\\)\\)\\s*\\.`),
      new RegExp(`${EX}result>\\s+<${EX}query2>\\s+\\(\\(\\s*<${EX}d>\\s*\\)\\)\\s*\\.`),
    ],
  },

  {
    name: '50 rdf collection materialization: rdf:first/rdf:rest triples become list terms',
    opt: { proofComments: false },
    input: ` ${U('s')} ${U('p')} _:l1.
_:l1 rdf:first ${U('a')}.
_:l1 rdf:rest _:l2.
_:l2 rdf:first ${U('b')}.
_:l2 rdf:rest rdf:nil.

{ ${U('s')} ${U('p')} ?lst. ?lst rdf:first ?x. } => { ${U('s')} ${U('q')} ?x. }.
{ ${U('s')} ${U('p')} ?lst. ?lst rdf:rest ?r. ?r rdf:first ?y. } => { ${U('s')} ${U('q2')} ?y. }.
{ ${U('s')} ${U('p')} ?lst. ?lst list:rest ?r. ?r list:first ?y. } => { ${U('s')} ${U('q3')} ?y. }.
`,
    expect: [
      new RegExp(`${EX}s>\\s+<${EX}q>\\s+<${EX}a>\\s*\\.`),
      new RegExp(`${EX}s>\\s+<${EX}q2>\\s+<${EX}b>\\s*\\.`),
      new RegExp(`${EX}s>\\s+<${EX}q3>\\s+<${EX}b>\\s*\\.`),
    ],
  },

  // -------------------------
  // Newer eyeling.js features
  // -------------------------

  {
    name: '50b regression: rdf:first/rest with variable subject binds existing N3 list term',
    opt: { proofComments: false },
    input: `@prefix : <http://example.org/> .

(1) <http://a.example/p> <http://a.example/o> .

{
    _:el1 <http://www.w3.org/1999/02/22-rdf-syntax-ns#first> 1 .
    _:el1 <http://www.w3.org/1999/02/22-rdf-syntax-ns#rest> <http://www.w3.org/1999/02/22-rdf-syntax-ns#nil> .
    _:el1 <http://a.example/p> <http://a.example/o> .
}
=>
{
    :result :has :success-literal-25.
}.

{} => {
    :test :contains :success-literal-25.
}.

{
    :result :has :success-literal-25.
}
=>
{
    :test :is true.
}.
`,
    expect: [/:result\s+:has\s+:success-literal-25\s*\./, /:test\s+:is\s+true\s*\./],
  },

  {
    name: '51 automatic output rendering: prints log:outputString values ordered by key (subject)',
    opt: ['-n'],
    input: `@prefix log: <http://www.w3.org/2000/10/swap/log#>.

<http://example.org/2> log:outputString "B".
<http://example.org/1> log:outputString "A".
`,
    // CLI prints concatenated strings and exits.
    check(out) {
      assert.equal(String(out).trimEnd(), 'AB');
    },
  },

  {
    name: '51b string:format: bound blank nodes in %s placeholders render instead of failing the whole rule',
    opt: ['-n'],
    input: `@prefix odrl: <http://www.w3.org/ns/odrl/2/> .
@prefix rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#>.
@prefix : <http://example.org/>.
@prefix log: <http://www.w3.org/2000/10/swap/log#> .
@prefix string: <http://www.w3.org/2000/10/swap/string#> .

:policy1
    a odrl:Agreement ;
    odrl:permission [
        odrl:target <http://example.com/asset:9898.movie> ;
        odrl:action odrl:play ;
        odrl:duty [
            odrl:action [
                rdf:value odrl:compensate ;
                odrl:refinement [
                    odrl:leftOperand :payAmount ;
                    odrl:operator odrl:eq ;
                    odrl:rightOperand 5
                ]
            ]
        ]
    ].

{
  ?P a odrl:Agreement .
  ?P odrl:permission [
      odrl:target ?T ;
      odrl:action ?Ignore ;
      odrl:duty [ odrl:action ?A ]
  ].
  ( "%% Duty_(a,t)(action:%s)\\n%% => ~Possible_(a,t)(~action:%s)\\n" ?A ?A ) string:format ?Str.
}
=>
{
  [] log:outputString ?Str.
}.
`,
    check(out) {
      const m = String(out).match(
        /^% Duty_\(a,t\)\(action:(_:[^)]+)\)\n% => ~Possible_\(a,t\)\(~action:(_:[^)]+)\)\n?$/,
      );
      assert.ok(m, `Expected formatted blank-node output, got: ${String(out)}`);
      assert.equal(m[1], m[2], 'Expected both %s placeholders to render the same blank node id');
    },
  },

  {
    name: '52 --ast: prints parse result as JSON array [prefixes, triples, frules, brules]',
    opt: ['--ast'],
    input: `@prefix ex: <http://example.org/>.
ex:s ex:p ex:o.
`,
    expect: [/^\s*\[/m],
    check(out) {
      const v = JSON.parse(String(out));
      assert.ok(Array.isArray(v), 'AST output should be a JSON array');
      assert.equal(v.length, 4, 'AST output should have 4 top-level elements');
      // The second element is the parsed triples array.
      assert.ok(Array.isArray(v[1]), 'AST[1] (triples) should be an array');
    },
  },

  {
    name: '52b parse: prefixed names allow %HH escapes and Unicode chars (N3 grammar)',
    opt: ['--ast'],
    input: `@prefix res: <http://example.org/res/>.

res:COUNTRY_United%20States rdfs:label "United States".
res:CITY_Chañaral rdfs:label "Chañaral".
`,
    check(out) {
      const v = JSON.parse(String(out));
      assert.ok(
        Array.isArray(v) && v.length === 4,
        'AST output should be a JSON array [prefixes, triples, frules, brules]',
      );
      const triples = v[1];
      assert.ok(Array.isArray(triples), 'AST[1] (triples) should be an array');
      const sIris = triples.map((t) => t.s && t.s.value);
      assert.ok(sIris.includes('http://example.org/res/COUNTRY_United%20States'));
      assert.ok(sIris.includes('http://example.org/res/CITY_Chañaral'));
    },
  },

  {
    name: '52c parse: prefixed local names preserve colons after the prefix separator',
    opt: ['-n'],
    input: `@prefix : <http://example.org/> .

:foo: a :Bar .

{
  <http://example.org/foo:> a <http://example.org/Bar> .
}
=>
{
  :result :has :success-literal-24 .
}.

{
  :result :has :success-literal-24 .
}
=>
{
  :test :is true .
}.
`,
    expect: [/:result\s+:has\s+:success-literal-24\s*\./, /:test\s+:is\s+true\s*\./],
  },

  {
    name: '52d regression: @base and @prefix remapping resolve relative IRIs incrementally',
    opt: { proofComments: false },
    input: `# Reference: https://www.w3.org/TR/turtle/#sec-iri-references
@base <http://foo/bar/> .
<a1> <b1> <c1> .
@base <http://example.org/ns/> .
<a2> <http://example.org/ns/b2> <c2> .
@base <foo/> .
<a3> <b3> <c3> .
@prefix : <bar#> .
:a4 :b4 :c4 .
@prefix : <http://example.org/ns2#> .
:a5 :b5 :c5 .

{
    <http://foo/bar/a1> <http://foo/bar/b1> <http://foo/bar/c1> .
    <http://example.org/ns/a2> <http://example.org/ns/b2> <http://example.org/ns/c2> .
    <http://example.org/ns/foo/a3> <http://example.org/ns/foo/b3> <http://example.org/ns/foo/c3> .
    <http://example.org/ns/foo/bar#a4> <http://example.org/ns/foo/bar#b4> <http://example.org/ns/foo/bar#c4> .
    <http://example.org/ns2#a5> <http://example.org/ns2#b5> <http://example.org/ns2#c5> .
}
=>
{
    :result :has :success-literal-28.
}.

{} => {
    :test :contains :success-literal-28.
}.

{
    :result :has :success-literal-28.
}
=>
{
    :test :is true.
}.
`,
    expect: [/:result\s+:has\s+:success-literal-28\s*\./, /:test\s+:is\s+true\s*\./],
  },

  {
    name: '52e regression: is/of works in blank node property lists with list values',
    opt: { proofComments: false },
    input: `@prefix : <http://example.org/> .
@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .

:thing :prop (1 2 3).

{
    (1 2 3) is :prop of :thing.
    [ is :prop of :thing ].
}
=>
{
    :result :has :success-literal-29.
}.

{} => {
    :test :contains :success-literal-29.
}.

{
    :result :has :success-literal-29.
}
=>
{
    :test :is true.
}.
`,
    expect: [/:result\s+:has\s+:success-literal-29\s*\./, /:test\s+:is\s+true\s*\./],
  },

  {
    name: '52f regression: has works with list values in statement predicate position',
    opt: { proofComments: false },
    input: `@prefix : <http://example.org/> .
@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .

:thing :prop (1 2 3).

{
    :thing has :prop (1 2 3).
}
=>
{
    :result :has :success-literal-30.
}.

{} => {
    :test :contains :success-literal-30.
}.

{
    :result :has :success-literal-30.
}
=>
{
    :test :is true.
}.
`,
    expect: [/:result\s+:has\s+:success-literal-30\s*\./, /:test\s+:is\s+true\s*\./],
  },

  {
    name: '52g regression: string:replace honors escaped dollar and backslash in replacement',
    opt: { proofComments: false },
    input: `@prefix : <http://example.org/> .
@prefix string: <http://www.w3.org/2000/10/swap/string#> .

{
    ("abcd" "b" "\\$\\\\") string:replace "a$\\cd".
}
=>
{
    :result :has :success-literal-8.
}.

{} => {
    :test :contains :success-literal-8.
}.

{
    :result :has :success-literal-8.
}
=>
{
    :test :is true.
}.
`,
    expect: [/:result\s+:has\s+:success-literal-8\s*\./, /:test\s+:is\s+true\s*\./],
  },

  {
    name: '53 --stream: prints prefixes used in input (not just derived output) before streaming triples',
    opt: ['--stream', '-n'],
    input: `@prefix ex: <http://example.org/>.
@prefix p: <http://premise.example/>.
@prefix unused: <http://unused.example/>.

ex:a p:trig ex:b.
{ ?s p:trig ?o. } => { ?s ex:q ?o. }.
`,
    expect: [
      /@prefix\s+ex:\s+<http:\/\/example\.org\/>\s*\./m,
      /@prefix\s+p:\s+<http:\/\/premise\.example\/>\s*\./m,
      /(?:ex:a|<http:\/\/example\.org\/a>)\s+(?:ex:q|<http:\/\/example\.org\/q>)\s+(?:ex:b|<http:\/\/example\.org\/b>)\s*\./m,
    ],
    notExpect: [/@prefix\s+unused:/m, /^#/m],
    check(out) {
      const lines = String(out).split(/\r?\n/);
      const firstNonPrefix = lines.findIndex((l) => {
        const t = l.trim();
        return t && !t.startsWith('@prefix');
      });
      assert.ok(firstNonPrefix > 0, 'Expected at least one @prefix line before the first triple');
      for (let i = 0; i < firstNonPrefix; i++) {
        const t = lines[i].trim();
        if (!t) continue;
        assert.ok(t.startsWith('@prefix'), `Non-prefix line found before first triple: ${lines[i]}`);
      }
    },
  },

  {
    name: '54 reasonStream: onDerived callback fires and includeInputFactsInClosure=false excludes input facts',
    run() {
      const input = `
{ <http://example.org/s> <http://example.org/p> <http://example.org/o>. }
  => { <http://example.org/s> <http://example.org/q> <http://example.org/o>. }.

<http://example.org/s> <http://example.org/p> <http://example.org/o>.
`;

      const seen = [];
      const r = reasonStream(input, {
        proof: false,
        includeInputFactsInClosure: false,
        onDerived: ({ triple }) => seen.push(triple),
      });

      // stash for check()
      this.seen = seen;
      this.result = r;
      return r.closureN3;
    },
    expect: [/http:\/\/example\.org\/q/m],
    notExpect: [/http:\/\/example\.org\/p/m],
    check(out, tc) {
      assert.equal(tc.seen.length, 1, 'Expected onDerived to be called once');
      assert.match(tc.seen[0], /http:\/\/example\.org\/q/, 'Expected streamed triple to be the derived one');
      // closureN3 should be exactly the derived triple (no input facts).
      assert.ok(String(out).trim().includes('http://example.org/q'));
      assert.ok(!String(out).includes('http://example.org/p'));
    },
  },
  {
    name: '55 issue #6: RDF list nodes should not be rewritten; list:* builtins should traverse rdf:first/rest',
    opt: {},
    input: `@prefix rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> .
@prefix list: <http://www.w3.org/2000/10/swap/list#> .
@prefix : <urn:example:> .

:path2 rdf:first :b; rdf:rest rdf:nil.
:path1 rdf:type :P; rdf:first :a; rdf:rest :path2.
:path1-nok rdf:type :P; rdf:first :a; rdf:rest (:b).

{ ?p rdf:type :P. ?p rdf:first ?first. }
=>
{ :result :query1 (?p ?first). }.

{ ?p rdf:type :P. (?p ?i) list:memberAt ?m. }
=>
{ :result :query2 (?p ?i ?m). }.
`,
    expect: [
      /:result\s+:query1\s+\(:path1\s+:a\)\s*\./,
      /:result\s+:query1\s+\(:path1-nok\s+:a\)\s*\./,
      /:result\s+:query2\s+\(:path1\s+0\s+:a\)\s*\./,
      /:result\s+:query2\s+\(:path1\s+1\s+:b\)\s*\./,
      /:result\s+:query2\s+\(:path1-nok\s+0\s+:a\)\s*\./,
      /:result\s+:query2\s+\(:path1-nok\s+1\s+:b\)\s*\./,
    ],
    notExpect: [/:result\s+:query1\s+\(\(:a\s+:b\)\s+:a\)/],
  },
  {
    name: '56 issue #6: duplicate rdf:first/rest statements should not break list:* builtins',
    opt: {},
    input: `@prefix rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> .
@prefix list: <http://www.w3.org/2000/10/swap/list#> .
@prefix : <urn:example:> .

# block 1
:path2 rdf:first :b; rdf:rest rdf:nil.
:path1 rdf:type :P; rdf:first :a; rdf:rest :path2.

:let :mylist (:c :d).
:let :mylist :path1.

{ :let :mylist ?p. ?p list:length ?l. }
=>
{ :result :query1 (?p ?l). }.

{ :let :mylist ?p. (?p ?i) list:memberAt ?m. }
=>
{ :result :query3 (?p ?i ?m). }.

# duplicated block (exact same statements)
:path2 rdf:first :b; rdf:rest rdf:nil.
:path1 rdf:type :P; rdf:first :a; rdf:rest :path2.

:let :mylist (:c :d).
:let :mylist :path1.

{ :let :mylist ?p. ?p list:length ?l. }
=>
{ :result :query1 (?p ?l). }.

{ :let :mylist ?p. (?p ?i) list:memberAt ?m. }
=>
{ :result :query3 (?p ?i ?m). }.
`,
    expect: [
      /:result\s+:query1\s+\(\(:c\s+:d\)\s+2\)\s*\./,
      /:result\s+:query1\s+\(:path1\s+2\)\s*\./,
      /:result\s+:query3\s+\(\(:c\s+:d\)\s+0\s+:c\)\s*\./,
      /:result\s+:query3\s+\(\(:c\s+:d\)\s+1\s+:d\)\s*\./,
      /:result\s+:query3\s+\(:path1\s+0\s+:a\)\s*\./,
      /:result\s+:query3\s+\(:path1\s+1\s+:b\)\s*\./,
    ],
  },

  {
    name: '57 issue #9: backward cycle with extra type guard should still derive label',
    opt: { proofComments: false },
    input: `@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
@prefix ex: <http://example.org/ns#> .

ex:w a ex:Woman .

{
  ?s a ex:Woman .
  ?s ex:label ?label .
} => {
  ?s rdfs:label ?label .
} .

{ ?s a ex:Human } <= { ?s a ex:Woman } .
{ ?s a ex:Animal } <= { ?s a ex:Human } .

{ ?s ex:label "human being" } <= {
  ?s a ex:Human .
  ?s a ex:Animal .
} .
`,
    expect: [
      /(?:ex:w|<http:\/\/example\.org\/ns#w>)\s+(?:rdfs:label|<http:\/\/www\.w3\.org\/2000\/01\/rdf-schema#label>)\s+"human being"\s*\./,
    ],
  },
  {
    name: '58 regression: top-level variable fact can satisfy a ground forward-rule premise',
    opt: { proofComments: false },
    input: `@prefix : <http://example.org/#>.

?X :p :o.

{ :s :p :o } => { :test :is true }.
`,
    expect: [/:(?:test)\s+:(?:is)\s+true\s*\./],
  },

  {
    name: '58b regression: fully variable top-level fact can trigger indexed ground forward rule',
    opt: { proofComments: false },
    input: `@prefix : <http://example.org/#>.

?S :p ?O.

{ :s :p :o } => { :test :is true }.
`,
    expect: [/:(?:test)\s+:(?:is)\s+true\s*\./],
  },

  {
    name: '58c regression: variable-predicate fact can trigger indexed IRI-predicate rule',
    opt: { proofComments: false },
    input: `@prefix : <http://example.org/#>.

?S ?P :o.

{ :s :p :o } => { :test :is true }.
`,
    expect: [/:(?:test)\s+:(?:is)\s+true\s*\./],
  },

  {
    name: '58d regression: numeric literal equivalence must not be pruned by object indexes',
    opt: { proofComments: false },
    input: `@prefix : <http://example.org/#>.

:a :v 1.0.
:b :v 2.0.

{
  ?x :v 1.00.
} => { :test :from ?x }.
`,
    expect: [/:(?:test)\s+:(?:from)\s+:(?:a)\s*\./],
    reject: [/:(?:test)\s+:(?:from)\s+:(?:b)\s*\./],
  },

  {
    name: '58e regression: demand-driven list index uses all bound positions',
    opt: { proofComments: false },
    input: `@prefix : <http://example.org/#>.

(:a :b1 :c) :relation :v1.
(:a :b2 :d) :relation :v2.
(:z :b3 :c) :relation :v3.

{ (:a ?middle :c) :relation ?value } => { :case :value ?value }.
`,
    expect: [/:(?:case)\s+:(?:value)\s+:(?:v1)\s*\./],
    reject: [/:(?:case)\s+:(?:value)\s+:(?:v[23])\s*\./],
  },

  {
    name: '59 regression: quoted-formula alpha-equivalence must not rename blanks introduced by outer substitution',
    opt: { proofComments: false },
    input: `@prefix : <http://example.org/> .
@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .
@prefix math: <http://www.w3.org/2000/10/swap/math#> .

_:x :hates { _:foo :making :mess }.

{
    ?A :hates { ?A :making :mess }.
}
=>
{
    ?A :hates :Himself.
}.

{
    ?A :hates :Himself.
}
=>
{
    :test :is false.
}.
`,
    notExpect: [/:(?:test)\s+:(?:is)\s+false\s*\./],
  },

  {
    name: '59b regression: log:includes rejects non-scope literal or term subjects',
    opt: { proofComments: false },
    input: `@prefix : <http://example.org/> .
@prefix log: <http://www.w3.org/2000/10/swap/log#> .
@base <http://example.org/> .

{ false log:includes true. } => { :result :has :fail-literal-1. }.
{ "foo" log:includes true. } => { :result :has :fail-literal-2. }.
{ :foo log:includes true. } => { :result :has :fail-literal-3. }.
{ 0 log:includes true. } => { :result :has :fail-literal-4. }.
{ 42.3 log:includes true. } => { :result :has :fail-literal-5. }.
{ (:foo 1 _:x) log:includes true. } => { :result :has :fail-literal-6. }.

{ } => {
  :test :contains :fail-literal-1, :fail-literal-2, :fail-literal-3, :fail-literal-4, :fail-literal-5, :fail-literal-6.
}.
`,
    expect: [
      /:(?:test)\s+:(?:contains)\s+:(?:fail-literal-1)\s*\./,
      /:(?:test)\s+:(?:contains)\s+:(?:fail-literal-2)\s*\./,
      /:(?:test)\s+:(?:contains)\s+:(?:fail-literal-3)\s*\./,
      /:(?:test)\s+:(?:contains)\s+:(?:fail-literal-4)\s*\./,
      /:(?:test)\s+:(?:contains)\s+:(?:fail-literal-5)\s*\./,
      /:(?:test)\s+:(?:contains)\s+:(?:fail-literal-6)\s*\./,
    ],
    notExpect: [
      /:(?:result)\s+:(?:has)\s+:(?:fail-literal-1)\s*\./,
      /:(?:result)\s+:(?:has)\s+:(?:fail-literal-2)\s*\./,
      /:(?:result)\s+:(?:has)\s+:(?:fail-literal-3)\s*\./,
      /:(?:result)\s+:(?:has)\s+:(?:fail-literal-4)\s*\./,
      /:(?:result)\s+:(?:has)\s+:(?:fail-literal-5)\s*\./,
      /:(?:result)\s+:(?:has)\s+:(?:fail-literal-6)\s*\./,
    ],
  },

  {
    name: '59c regression: integer-safe math absoluteValue, negation, and rounded preserve large integers',
    opt: { proofComments: false },
    input: `@prefix : <http://example.org/> .
@prefix math: <http://www.w3.org/2000/10/swap/math#> .
@base <http://example.org/> .

{ 9999999999999999 math:absoluteValue ?X. ?X math:notEqualTo 9999999999999999. } => { :result :has :fail-abs. }.
{ 9999999999999999 math:negation ?X. ?X math:negation ?Y. ?Y math:notEqualTo 9999999999999999. } => { :result :has :fail-neg. }.
{ 9999999999999999 math:rounded ?X. ?X math:notEqualTo 9999999999999999. } => { :result :has :fail-round. }.

{ } => {
  :test :contains :fail-abs, :fail-neg, :fail-round.
}.
`,
    expect: [
      /:(?:test)\s+:(?:contains)\s+:(?:fail-abs)\s*\./,
      /:(?:test)\s+:(?:contains)\s+:(?:fail-neg)\s*\./,
      /:(?:test)\s+:(?:contains)\s+:(?:fail-round)\s*\./,
    ],
    notExpect: [
      /:(?:result)\s+:(?:has)\s+:(?:fail-abs)\s*\./,
      /:(?:result)\s+:(?:has)\s+:(?:fail-neg)\s*\./,
      /:(?:result)\s+:(?:has)\s+:(?:fail-round)\s*\./,
    ],
  },

  {
    name: '60 regression: log:includes must match quoted triples with variable predicates',
    opt: { proofComments: false },
    input: `@prefix : <http://example.org/> .
@prefix log: <http://www.w3.org/2000/10/swap/log#> .
@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .
@prefix rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> .
@base <http://example.org/>.

{
    { ?X ?Y ?Z. } log:includes { :a :b :c. }.
}
=>
{
    ?X ?Y ?Z.
    {
        :a :b :c.
    }
    =>
    {
        :result :has :success-literal-3.
    }.
}.

{ } => {
    :test :contains :success-literal-3.
}.

{
    :result :has :success-literal-3.
}
=>
{
    :test :is true.
}.
`,
    expect: [/:(?:test)\s+:(?:contains)\s+:(?:success-literal-3)\s*\./, /:(?:test)\s+:(?:is)\s+true\s*\./],
  },

  {
    name: '60a regression: log:includes explicit-scope blank node is returned as blank, not synthetic variable',
    opt: { proofComments: false },
    input: `@prefix : <http://example.org/ns#> .
@prefix log: <http://www.w3.org/2000/10/swap/log#>.

{
  {
    _:b1 a :Mortal .
  } log:includes {
    ?CS ?CP ?CO .
  } .
}
=>
{
  _:b2 :conclusion {
    ?CS ?CP ?CO .
  } .
} .
`,
    expect: [/_:sk_\d+\s+:(?:conclusion)\s+\{\s*_:b\d+\s+a\s+:(?:Mortal)\s*\.\s*\}\s*\./s],
    notExpect: [/\?_b\d+\s+a\s+:(?:Mortal)/],
  },

  {
    name: '61 RDF/JS input + rule objects: reason() accepts quads with rules',
    run() {
      const ex = 'http://example.org/';
      const s = rdfjs.namedNode(ex + 's');
      const p = rdfjs.namedNode(ex + 'p');
      const o = rdfjs.namedNode(ex + 'o');
      const out = reason(
        { proofComments: false },
        {
          quads: [rdfjs.quad(s, p, o, rdfjs.defaultGraph())],
          rules: [
            {
              _type: 'Rule',
              premise: [
                {
                  _type: 'Triple',
                  s: { _type: 'Iri', value: ex + 's' },
                  p: { _type: 'Iri', value: ex + 'p' },
                  o: { _type: 'Iri', value: ex + 'o' },
                },
              ],
              conclusion: [
                {
                  _type: 'Triple',
                  s: { _type: 'Iri', value: ex + 's' },
                  p: { _type: 'Iri', value: ex + 'q' },
                  o: { _type: 'Iri', value: ex + 'o' },
                },
              ],
              isForward: true,
              isFuse: false,
              headBlankLabels: [],
            },
          ],
        },
      );
      return out;
    },
    expect: [/http:\/\/example\.org\/q/m],
  },
  {
    name: '62 RDF/JS output: reasonStream can emit quads and closureQuads from rule objects',
    run() {
      const ex = 'http://example.org/';
      const s = rdfjs.namedNode(ex + 's');
      const p = rdfjs.namedNode(ex + 'p');
      const o = rdfjs.namedNode(ex + 'o');
      const seen = [];
      const result = reasonStream(
        {
          quads: [rdfjs.quad(s, p, o, rdfjs.defaultGraph())],
          rules: [
            {
              _type: 'Rule',
              premise: [
                {
                  _type: 'Triple',
                  s: { _type: 'Var', name: 'x' },
                  p: { _type: 'Iri', value: ex + 'p' },
                  o: { _type: 'Var', name: 'y' },
                },
              ],
              conclusion: [
                {
                  _type: 'Triple',
                  s: { _type: 'Var', name: 'x' },
                  p: { _type: 'Iri', value: ex + 'q' },
                  o: { _type: 'Var', name: 'y' },
                },
              ],
              isForward: true,
              isFuse: false,
              headBlankLabels: [],
            },
          ],
        },
        {
          rdfjs: true,
          includeInputFactsInClosure: false,
          onDerived: ({ quad }) => seen.push(quad),
        },
      );
      this.seen = seen;
      this.result = result;
      return result.closureN3;
    },
    expect: [/http:\/\/example\.org\/q/m],
    notExpect: [/http:\/\/example\.org\/p/m],
    check(outputIgnored, tc) {
      assert.equal(tc.seen.length, 1, 'Expected one streamed RDF/JS quad');
      assert.equal(tc.seen[0].termType, 'Quad');
      assert.equal(tc.seen[0].predicate.value, 'http://example.org/q');
      assert.ok(Array.isArray(tc.result.closureQuads), 'Expected closureQuads array');
      assert.equal(tc.result.closureQuads.length, 1);
      assert.equal(tc.result.closureQuads[0].object.value, 'http://example.org/o');
    },
  },
  {
    name: '63 RDF/JS async generator: reasonRdfJs yields derived quads from rule objects',
    async run() {
      const ex = 'http://example.org/';
      const quads = [];
      for await (const quad of reasonRdfJs({
        quads: [rdfjs.quad(rdfjs.namedNode(ex + 'a'), rdfjs.namedNode(ex + 'p'), rdfjs.namedNode(ex + 'b'))],
        rules: [
          {
            _type: 'Rule',
            premise: [
              {
                _type: 'Triple',
                s: { _type: 'Var', name: 'x' },
                p: { _type: 'Iri', value: ex + 'p' },
                o: { _type: 'Var', name: 'y' },
              },
            ],
            conclusion: [
              {
                _type: 'Triple',
                s: { _type: 'Var', name: 'x' },
                p: { _type: 'Iri', value: ex + 'q' },
                o: { _type: 'Var', name: 'y' },
              },
            ],
            isForward: true,
            isFuse: false,
            headBlankLabels: [],
          },
        ],
      })) {
        quads.push(quad);
      }
      this.quads = quads;
      return quads.map((q) => `${q.subject.value} ${q.predicate.value} ${q.object.value}`).join('\n');
    },
    expect: [/http:\/\/example\.org\/q/],
    check(outputIgnored, tc) {
      assert.equal(tc.quads.length, 1, 'Expected one yielded quad');
      assert.equal(tc.quads[0].predicate.value, 'http://example.org/q');
      assert.equal(tc.quads[0].graph.termType, 'DefaultGraph');
    },
  },
  {
    name: '63a RDF/JS export: reasonRdfJs emits RDF 1.2 Quad terms for singleton graph terms',
    async run() {
      const ex = 'http://example.org/';
      const input = `@prefix : <${ex}>.
:a :p :b.
{ :a :p :b. } => { :x :holds { :a :p :b. }. :x :ok :yes. }.`;
      const quads = [];
      for await (const quad of reasonRdfJs(input)) {
        quads.push(quad);
      }
      this.quads = quads;
      return quads.map((q) => `${q.subject.value} ${q.predicate.value} ${q.object.termType}:${q.object.value}`).join('\n');
    },
    expect: [/http:\/\/example\.org\/ok/, /http:\/\/example\.org\/holds\s+Quad:/],
    check(outputIgnored, tc) {
      assert.equal(tc.quads.length, 2, 'Expected both derived facts as RDF/JS quads');
      const holds = tc.quads.find((q) => q.predicate.value === 'http://example.org/holds');
      assert.ok(holds, 'Expected :holds quad');
      assert.equal(holds.object.termType, 'Quad');
      assert.equal(holds.object.subject.value, 'http://example.org/a');
      assert.equal(holds.object.predicate.value, 'http://example.org/p');
      assert.equal(holds.object.object.value, 'http://example.org/b');
    },
  },
  {
    name: '63b RDF/JS export: reasonStream converts singleton graph terms without skipUnsupportedRdfJs',
    run() {
      const ex = 'http://example.org/';
      const input = `@prefix : <${ex}>.
:a :p :b.
{ :a :p :b. } => { :x :holds { :a :p :b. }. :x :ok :yes. }.`;
      const seen = [];
      const result = reasonStream(input, {
        rdfjs: true,
        includeInputFactsInClosure: false,
        onDerived: ({ triple, quad }) => seen.push({ triple, quad }),
      });
      this.seen = seen;
      this.result = result;
      return result.closureN3;
    },
    expect: [/:holds/, /:ok/],
    check(outputIgnored, tc) {
      assert.equal(tc.seen.length, 2, 'Expected both derived facts to reach onDerived');
      assert.equal(tc.seen.filter((x) => x.quad).length, 2, 'Expected both RDF/JS quads in onDerived');
      assert.ok(Array.isArray(tc.result.closureQuads), 'Expected closureQuads array');
      assert.equal(tc.result.closureQuads.length, 2, 'Expected both RDF/JS quads in closureQuads');
      assert.ok(
        tc.result.closureQuads.some(
          (q) => q.predicate.value === 'http://example.org/holds' && q.object.termType === 'Quad',
        ),
        'Expected RDF 1.2 Quad term object in closureQuads',
      );
      assert.match(tc.result.closureN3, /:holds/, 'Expected N3 closure to retain quoted-formula triple');
    },
  },
  {
    name: '64 RDF/JS input: named-graph quads are represented as log:nameOf graph terms',
    run() {
      const ex = 'http://example.org/';
      const result = reasonStream(
        {
          quads: [
            rdfjs.quad(
              rdfjs.namedNode(ex + 's'),
              rdfjs.namedNode(ex + 'p'),
              rdfjs.namedNode(ex + 'o'),
              rdfjs.namedNode(ex + 'g'),
            ),
          ],
        },
        { rdfjs: true },
      );
      this.result = result;
      return result.closureN3;
    },
    expect: [/log:nameOf/, /http:\/\/example\.org\/g/, /http:\/\/example\.org\/s/],
    check(outputIgnored, tc) {
      assert.equal(tc.result.closureQuads.length, 1, 'Expected one named-graph RDF/JS quad');
      assert.equal(tc.result.closureQuads[0].graph.value, 'http://example.org/g');
    },
  },
  {
    name: '64a RDF/JS input: Quad terms are accepted as RDF 1.2 triple terms',
    run() {
      const ex = 'http://example.org/';
      const quoted = rdfjs.quad(
        rdfjs.namedNode(ex + 's'),
        rdfjs.namedNode(ex + 'p'),
        rdfjs.namedNode(ex + 'o'),
      );
      const result = reasonStream(
        {
          quads: [rdfjs.quad(rdfjs.namedNode(ex + 'obs'), rdfjs.namedNode(ex + 'about'), quoted)],
        },
        { rdf: true, rdfjs: true },
      );
      this.result = result;
      return result.closureN3;
    },
    expect: [/<<\(\s+<http:\/\/example\.org\/s>\s+<http:\/\/example\.org\/p>\s+<http:\/\/example\.org\/o>\s+\)>>/],
    check(outputIgnored, tc) {
      assert.equal(tc.result.closureQuads.length, 1, 'Expected one RDF/JS quad');
      assert.equal(tc.result.closureQuads[0].object.termType, 'Quad');
      assert.equal(tc.result.closureQuads[0].object.subject.value, 'http://example.org/s');
    },
  },
  {
    name: '64b RDF/JS input: object with quads and n3 text is merged',
    run() {
      const ex = 'http://example.org/';
      const result = reasonStream(
        {
          n3: `@prefix : <${ex}>.
{ ?x :p ?y. } => { ?x :q ?y. } .`,
          quads: [rdfjs.quad(rdfjs.namedNode(ex + 'a'), rdfjs.namedNode(ex + 'p'), rdfjs.namedNode(ex + 'b'))],
        },
        { includeInputFactsInClosure: false, rdfjs: true },
      );
      this.result = result;
      return result.closureN3;
    },
    expect: [/:a\s+:q\s+:b/],
    check(outputIgnored, tc) {
      assert.equal(tc.result.closureQuads.length, 1, 'Expected one derived RDF/JS quad');
      assert.equal(tc.result.closureQuads[0].predicate.value, 'http://example.org/q');
    },
  },
  {
    name: '65 Eyeling rule objects: reasonStream accepts Rule-like JSON with RDF/JS quads',
    run() {
      const ex = 'http://example.org/';
      const out = reasonStream(
        {
          quads: [
            rdfjs.quad(rdfjs.namedNode(ex + 'alice'), rdfjs.namedNode(ex + 'parent'), rdfjs.namedNode(ex + 'bob')),
          ],
          rules: [
            {
              _type: 'Rule',
              premise: [
                {
                  _type: 'Triple',
                  s: { _type: 'Var', name: 'x' },
                  p: { _type: 'Iri', value: ex + 'parent' },
                  o: { _type: 'Var', name: 'y' },
                },
              ],
              conclusion: [
                {
                  _type: 'Triple',
                  s: { _type: 'Var', name: 'x' },
                  p: { _type: 'Iri', value: ex + 'ancestor' },
                  o: { _type: 'Var', name: 'y' },
                },
              ],
              isForward: true,
              isFuse: false,
              headBlankLabels: [],
            },
          ],
        },
        { includeInputFactsInClosure: false },
      );
      return out.closureN3;
    },
    expect: [/http:\/\/example\.org\/ancestor/m],
    notExpect: [/http:\/\/example\.org\/parent/m],
  },
  {
    name: '66 Eyeling AST bundle: reason() accepts [prefixes, triples, frules, brules]',
    run() {
      const ex = 'http://example.org/';
      return reason({ proofComments: false }, [
        {
          _type: 'PrefixEnv',
          map: {
            rdf: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#',
            rdfs: 'http://www.w3.org/2000/01/rdf-schema#',
            xsd: 'http://www.w3.org/2001/XMLSchema#',
            log: 'http://www.w3.org/2000/10/swap/log#',
            math: 'http://www.w3.org/2000/10/swap/math#',
            string: 'http://www.w3.org/2000/10/swap/string#',
            list: 'http://www.w3.org/2000/10/swap/list#',
            time: 'http://www.w3.org/2000/10/swap/time#',
            genid: 'https://eyereasoner.github.io/.well-known/genid/',
            '': '',
          },
          baseIri: '',
        },
        [
          {
            _type: 'Triple',
            s: { _type: 'Iri', value: ex + 'alice' },
            p: { _type: 'Iri', value: ex + 'parent' },
            o: { _type: 'Iri', value: ex + 'bob' },
          },
        ],
        [
          {
            _type: 'Rule',
            premise: [
              {
                _type: 'Triple',
                s: { _type: 'Var', name: 'x' },
                p: { _type: 'Iri', value: ex + 'parent' },
                o: { _type: 'Var', name: 'y' },
              },
            ],
            conclusion: [
              {
                _type: 'Triple',
                s: { _type: 'Var', name: 'x' },
                p: { _type: 'Iri', value: ex + 'ancestor' },
                o: { _type: 'Var', name: 'y' },
              },
            ],
            isForward: true,
            isFuse: false,
            headBlankLabels: [],
          },
        ],
        [],
      ]);
    },
    expect: [/http:\/\/example\.org\/ancestor/m],
  },
  {
    name: '67 CLI stdin: accepts piped N3 when no file argument is given',
    run() {
      const input = `@prefix : <http://example.org/> .
:Socrates a :Man .
{ ?x a :Man } => { ?x a :Mortal } .
`;
      const r = spawnSync(process.execPath, [path.join(ROOT, 'eyeling.js')], {
        input,
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      if (r.error) throw r.error;
      if (r.status !== 0) {
        const err = new Error(`CLI failed with exit ${r.status}`);
        err.code = r.status;
        err.stdout = r.stdout;
        err.stderr = r.stderr;
        throw err;
      }
      return r.stdout;
    },
    expect: [/:(?:Socrates)\s+a\s+:(?:Mortal)\s*\./],
  },
  {
    name: '68 CLI stdin: accepts explicit - for stdin',
    run() {
      const input = `@prefix : <http://example.org/> .
:Socrates a :Man .
{ ?x a :Man } => { ?x a :Mortal } .
`;
      const r = spawnSync(process.execPath, [path.join(ROOT, 'eyeling.js'), '-'], {
        input,
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      if (r.error) throw r.error;
      if (r.status !== 0) {
        const err = new Error(`CLI failed with exit ${r.status}`);
        err.code = r.status;
        err.stdout = r.stdout;
        err.stderr = r.stderr;
        throw err;
      }
      return r.stdout;
    },
    expect: [/:(?:Socrates)\s+a\s+:(?:Mortal)\s*\./],
  },

  {
    name: '240 custom builtin module can be loaded via --builtin',
    run() {
      const tmp = require('node:fs').mkdtempSync(
        require('node:path').join(require('node:os').tmpdir(), 'eyeling-builtin-'),
      );
      const modPath = require('node:path').join(tmp, 'hello-builtin.js');
      require('node:fs').writeFileSync(
        modPath,
        `module.exports = ({ registerBuiltin, internLiteral, unifyTerm, terms }) => {\n` +
          `  const { Var } = terms;\n` +
          `  registerBuiltin("http://example.org/custom#hello", ({ goal, subst }) => {\n` +
          `    const lit = internLiteral("\\"world\\"");\n` +
          `    if (goal.o instanceof Var) { const s2 = { ...subst }; s2[goal.o.name] = lit; return [s2]; }\n` +
          `    const s2 = unifyTerm(goal.o, lit, subst);\n` +
          `    return s2 !== null ? [s2] : [];\n` +
          `  });\n` +
          `};\n`,
        'utf8',
      );
      const out = reasonQuiet(
        { builtinModules: [modPath] },
        `@prefix : <http://example.org/> .\n@prefix cb: <http://example.org/custom#> .\n{ :x cb:hello ?o . } => { :x :value ?o . } .\n:x cb:hello ?o .\n`,
      );
      require('node:fs').rmSync(tmp, { recursive: true, force: true });
      return out;
    },
    expect: [/:x :value "world" \./m],
  },

  {
    name: '241 regression: quoted-formula blanks in rule bodies stay blank through log:conjunction',
    opt: { proofComments: false },
    input: `@prefix log: <http://www.w3.org/2000/10/swap/log#> .
@prefix rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> .
@prefix : <http://example.org/ns#> .

{
  ( { ?S a :Subject } { [] a :Thing } ) log:conjunction ?Z.
}
=>
{
  :result :is ?Z.
}.
`,
    expect: [/:result\s+:is\s+\{[\s\S]*\?S\s+a\s+:Subject\s*\.[\s\S]*_:(?:b\d+)\s+a\s+:Thing\s*\.[\s\S]*\}\s*\./m],
    notExpect: [/\?_b\d+\s+a\s+:Thing\s*\./],
  },
  {
    name: '242 regression: log:includes existentializes blank nodes inside quoted formula patterns',
    opt: { proofComments: false },
    input: `@prefix : <http://example.org/> .
@prefix log: <http://www.w3.org/2000/10/swap/log#> .
@prefix rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> .

:doc :graph {
  :perm :duty [
    :action :inform ;
    :constraint [
      :kind :notice ;
      :days 3
    ]
  ]
} .

{
  :doc :graph ?G .
  ?G log:includes {
    :perm :duty [
      :action :inform ;
      :constraint [
        :kind :notice ;
        :days ?D
      ]
    ]
  } .
}
=>
{
  :result :days ?D ;
          :status :matched .
}.
`,
    expect: [
      /:result\s+:days\s+3(?:\s*\^\^<http:\/\/www\.w3\.org\/2001\/XMLSchema#integer>)?\s*\./,
      /:result\s+:status\s+:matched\s*\./,
    ],
  },
  {
    name: 'issue #31: log:notIncludes existentializes blank nodes nested inside list arguments',
    opt: { proofComments: false },
    input: `@prefix log: <http://www.w3.org/2000/10/swap/log#> .
@prefix list: <http://www.w3.org/2000/10/swap/list#> .
@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .
@prefix : <http://example.org/> .

{
    ?value list:in ("foo" 5) .
    [] log:notIncludes { ([] xsd:string) log:dtlit ?value } .
} => {
    :result :is ?value
} .
`,
    expect: [/:result\s+:is\s+5\s*\./m],
    notExpect: [/:result\s+:is\s+"foo"\s*\./m],
  },

  {
    name: '243aa regression: collectAllIn keeps outer blank-node bindings fixed in quoted formulas',
    opt: { proofComments: false },
    input: `@prefix log: <http://www.w3.org/2000/10/swap/log#> .
@prefix ex: <http://example.org/> .

ex:a a ex:Person ; ex:name "A" .
_:b a ex:Person ; ex:name "B" .

{
  ?person a ex:Person .
  (?x { ?person ex:name ?x } ?xs) log:collectAllIn ?SCOPE .
}
=>
{
  ?person ex:names ?xs .
} .
`,
    expect: [/ex:a\s+ex:names\s+\("A"\)\s*\./, /_:[^\s]+\s+ex:names\s+\("B"\)\s*\./],
    notExpect: [/_:[^\s]+\s+ex:names\s+\("A"\s+"B"\)\s*\./, /_:[^\s]+\s+ex:names\s+\("B"\s+"A"\)\s*\./],
  },

  {
    name: '243a regression: collectAllIn treats quoted-formula blanks existentially',
    opt: { proofComments: false },
    input: `@prefix : <http://example.org/> .
@prefix log: <http://www.w3.org/2000/10/swap/log#> .

:a :p [ :q 1 ] .
:b :p [ :q 2 ] .

{
  ( ?s { ?s :p [ :q 1 ] . } ?xs ) log:collectAllIn _:scope .
  ?xs log:equalTo ( :a ) .
}
=>
{
  :test :is true .
}.
`,
    expect: [/:(?:test)\s+:(?:is)\s+true\s*\./],
  },

  {
    name: '243 regression: quoted formulas remain isolated from collectAllIn rule-body rewrites',
    opt: { proofComments: false },
    input: `@prefix :     <http://example.org/jade-eigen-loom#> .
@prefix math: <http://www.w3.org/2000/10/swap/math#> .
@prefix list: <http://www.w3.org/2000/10/swap/list#> .
@prefix log:  <http://www.w3.org/2000/10/swap/log#> .

:PCA1 :points (
  [ :id 1 ; :x 2.0  ; :y 1.0  ]
  [ :id 2 ; :x 3.0  ; :y 2.0  ]
  [ :id 3 ; :x 4.0  ; :y 3.2  ]
  [ :id 4 ; :x 5.0  ; :y 5.1  ]
  [ :id 5 ; :x 6.0  ; :y 7.9  ]
  [ :id 6 ; :x 7.0  ; :y 13.0 ]
  [ :id 7 ; :x 20.0 ; :y -3.0 ]
) .

{
  :PCA1 :points ?pts .
  ?pts list:length ?n .
  ( ?x { ?pts list:member ?p . ?p :x ?x . } ?xs ) log:collectAllIn _:m1 .
  ?xs math:sum ?sumX .
  (?sumX ?n) math:quotient ?meanX .
}
=>
{
  :result :xs ?xs ; :sumX ?sumX ; :meanX ?meanX .
}.
`,
    expect: [
      /:result\s+:xs\s+\(2\.0 3\.0 4\.0 5\.0 6\.0 7\.0 20\.0\)\s*\./,
      /:result\s+:sumX\s+"47"\^\^xsd:decimal\s*\./,
      /:result\s+:meanX\s+"6\.714285714285714"\^\^xsd:decimal\s*\./,
    ],
    notExpect: [/:result\s+:sumX\s+"329"\^\^xsd:decimal\s*\./, /:result\s+:meanX\s+"47"\^\^xsd:decimal\s*\./],
  },
  {
    name: '244 regression: scoped collectAllIn is stratified after scoped notIncludes',
    opt: { proofComments: false },
    input: `@prefix : <http://example.org/> .
@prefix log: <http://www.w3.org/2000/10/swap/log#> .

:a :x 1 .
:b :x 1 .

{ ?s :x 1 . ?X log:notIncludes { ?s :marked ?X } } => { ?s :marked true } .
{ ( ?s { ?s :marked true } ?all ) log:collectAllIn ?scope } => { :result :marked ?all } .
`,
    expect: [
      /^:a\s+:marked\s+true\s*\./m,
      /^:b\s+:marked\s+true\s*\./m,
      /^:result\s+:marked\s+\(:a\s+:b\)\s*\./m,
    ],
    notExpect: [/^:result\s+:marked\s+\(\)\s*\./m],
  },

  {
    name: '244a regression: scoped strata propagate through monotone rules',
    opt: { proofComments: false },
    input: `@prefix log: <http://www.w3.org/2000/10/swap/log#> .
@prefix : <http://example.org/ns#> .

:a :x 1 . :b :x 1 .
{ ?s :x 1 . ?f log:notIncludes { ?s :excluded true } } => { ?s :marked true } .
{ ?s :marked true } => { ?s :flagged true } .
{ ( ?s { ?s :flagged true } ?all ) log:collectAllIn ?scope } => { :result :hasList ?all }.
`,
    expect: [
      /^:a\s+:flagged\s+true\s*\./m,
      /^:b\s+:flagged\s+true\s*\./m,
      /^:result\s+:hasList\s+\(:a\s+:b\)\s*\./m,
    ],
    notExpect: [/^:result\s+:hasList\s+\(\)\s*\./m],
  },

  {
    name: '244b regression: mutually negative scoped rules use successive snapshots',
    opt: { proofComments: false },
    input: `@prefix : <http://ex/> .
@prefix log: <http://www.w3.org/2000/10/swap/log#> .

{ ?f log:notIncludes { :q :holds true } } => { :p :holds true } .
{ ?g log:notIncludes { :p :holds true } } => { :q :holds true } .
`,
    expect: [/^:p\s+:holds\s+true\s*\./m],
    notExpect: [/^:q\s+:holds\s+true\s*\./m],
  },

  {
    name: 'issue #24: unreachable wildcard rule does not lose derivations',
    opt: { proofComments: false },
    input: `@prefix log: <http://www.w3.org/2000/10/swap/log#> .
@prefix : <http://example.org/#> .

:s :p :o .

{ ?f log:notIncludes { :no :such :fact } } => { :negation :fired true } .
{ ?x :q ?y } => { ?x :lost true } .
{ ?x :p ?y } => { ?x :q ?y } .
{ ?a ?pp ?b . ?a :never true } => { ?b ?pp ?a } .
`,
    expect: [
      /^:negation\s+:fired\s+true\s*\./m,
      /^:s\s+:q\s+:o\s*\./m,
      /^:s\s+:lost\s+true\s*\./m,
    ],
  },

  {
    name: '244 regression: log:dtlit recognizes shorthand numeric and boolean literals',
    opt: { proofComments: false },
    input: `@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .
@prefix log: <http://www.w3.org/2000/10/swap/log#> .
@prefix : <http://example.org#> .

:let :term 4, 2.5, 3e1, true, "3"^^xsd:integer .

{
  :let :term ?term .
  (?text ?datatype) log:dtlit ?term .
}
=>
{
  ?term :is (?text ?datatype) .
}.
`,
    expect: [
      /^4\s+:is\s+\("4"\s+xsd:integer\)\s*\./m,
      /^2\.5\s+:is\s+\("2\.5"\s+xsd:decimal\)\s*\./m,
      /^3e1\s+:is\s+\("3e1"\s+xsd:double\)\s*\./m,
      /^true\s+:is\s+\("true"\s+xsd:boolean\)\s*\./m,
      /^"3"\^\^xsd:integer\s+:is\s+\("3"\s+xsd:integer\)\s*\./m,
    ],
  },
  {
    name: '245 regression: log:includes sees quoted log:implies triples as data',
    opt: { proofComments: false },
    input: `@prefix : <http://example.org/> .
@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#>.
@prefix log: <http://www.w3.org/2000/10/swap/log#> .

<> :data {
    {
        ?A a ?B .
        ?B rdfs:subClassOf ?C.
    }
    =>
    {
        ?A a ?C .
    }.
}.

{
    ?W :data ?F.
    ?F log:includes { ?X log:implies ?Y }.
}
=>
{
    :result :is ?X .
}.
`,
    expect: [/^:result\s+:is\s+\{[\s\S]*\?A\s+a\s+\?B\s*\.[\s\S]*\?B\s+rdfs:subClassOf\s+\?C\s*\.[\s\S]*\}\s*\./m],
  },
  {
    name: '246 regression: log:includes sees quoted log:impliedBy triples as data',
    opt: { proofComments: false },
    input: `@prefix : <http://example.org/> .
@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#>.
@prefix log: <http://www.w3.org/2000/10/swap/log#> .

<> :data {
    {
        ?A a ?C .
    }
    <=
    {
        ?A a ?B .
        ?B rdfs:subClassOf ?C.
    }.
}.

{
    ?W :data ?F.
    ?F log:includes { ?Y <= ?X }.
}
=>
{
    :result :is ?X .
}.
`,
    expect: [/^:result\s+:is\s+\{[\s\S]*\?A\s+a\s+\?B\s*\.[\s\S]*\?B\s+rdfs:subClassOf\s+\?C\s*\.[\s\S]*\}\s*\./m],
  },
  {
    name: 'regression: log:rawType distinguishes EYE labeled and unlabeled blank nodes',
    opt: { proofComments: false },
    input: `@prefix log: <http://www.w3.org/2000/10/swap/log#> .
@prefix : <http://example.org/ns#> .

_:named :p :labeledInput .
[] :p :unlabeledInput .
[ :detail :value ] :p :propertyListInput .

{ ?x :p :labeledInput . ?x log:rawType log:LabeledBlankNode }
=> { :test :labeledBlankNode true } .

{ ?x :p :unlabeledInput . ?x log:rawType log:UnlabeledBlankNode }
=> { :test :unlabeledBlankNode true } .

{ ?x :p :propertyListInput . ?x log:rawType log:UnlabeledBlankNode }
=> { :test :propertyListBlankNode true } .

{ ?x :p :labeledInput . ?x log:rawType log:UnlabeledBlankNode }
=> { :test :wrongType true } .
`,
    expect: [
      /^:test\s+:labeledBlankNode\s+true\s*\./m,
      /^:test\s+:unlabeledBlankNode\s+true\s*\./m,
      /^:test\s+:propertyListBlankNode\s+true\s*\./m,
    ],
    notExpect: [/^:test\s+:wrongType\s+true\s*\./m],
  },

  {
    name: 'regression: log:rawType accepts quoted variables found via log:includes',
    opt: { proofComments: false },
    input: `@prefix log: <http://www.w3.org/2000/10/swap/log#> .
@prefix rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> .
@prefix : <http://example.org/ns#> .

{ ?X :likes ?Y } <= { ?X :loves ?Y }.

{
  ?X log:impliedBy ?Y .
  ?X log:includes { ?Z1 :likes ?Z2 }.
  ?Z1 log:rawType ?T.
}
=>
{
  :test :is true .
}.
`,
    expect: [/^:test\s+:is\s+true\s*\./m],
  },
  {
    name: 'regression: quoted-formula backward-rule heads must bind shared variables for later goals',
    opt: { proofComments: false },
    input: `@prefix : <http://example.org/> .
@prefix log: <http://www.w3.org/2000/10/swap/log#> .

{ :a :b :c } a :Statement .

{ ?A :has { ?S ?P ?O } }
<=
{
  ?A log:includes { ?S ?P ?O }.
}.

{
  ?A a :Statement .
  ?A :has { ?S ?P ?O }.
  ?S log:rawType log:Other.
  ?P log:rawType log:Other.
  ?O log:rawType log:Other.
}
=>
{
  :test :is true .
}.
`,
    expect: [/^:test\s+:is\s+true\s*\./m],
  },
  {
    name: '69 CLI multi-input: parses files separately and reasons over merged AST',
    run() {
      const os = require('node:os');
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'eyeling-multi-input-'));
      const factsPath = path.join(tmp, 'facts.n3');
      const rulesPath = path.join(tmp, 'rules.n3');

      fs.writeFileSync(factsPath, '@prefix : <http://example.org/> .\n:Socrates a :Man .\n', 'utf8');
      fs.writeFileSync(rulesPath, '@prefix : <http://example.org/> .\n{ ?x a :Man } => { ?x a :Mortal } .\n', 'utf8');

      try {
        const r = spawnSync(process.execPath, [path.join(ROOT, 'eyeling.js'), factsPath, rulesPath], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          maxBuffer: DEFAULT_MAX_BUFFER,
        });
        if (r.error) throw r.error;
        if (r.status !== 0) {
          const err = new Error(`CLI failed with exit ${r.status}`);
          err.code = r.status;
          err.stdout = r.stdout;
          err.stderr = r.stderr;
          throw err;
        }
        return r.stdout;
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
    expect: [/:(?:Socrates)\s+a\s+:(?:Mortal)\s*\./],
  },
  {
    name: '70 CLI multi-input: scopes blank node labels per source',
    run() {
      const os = require('node:os');
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'eyeling-multi-blank-'));
      const leftPath = path.join(tmp, 'left.n3');
      const rightPath = path.join(tmp, 'right.n3');
      const rulePath = path.join(tmp, 'rule.n3');

      fs.writeFileSync(leftPath, '@prefix : <http://example.org/> .\n_:x :p :a .\n', 'utf8');
      fs.writeFileSync(rightPath, '@prefix : <http://example.org/> .\n_:x :q :b .\n', 'utf8');
      fs.writeFileSync(
        rulePath,
        '@prefix : <http://example.org/> .\n{ ?x :p :a . ?x :q :b . } => { :bad :merged true } .\n',
        'utf8',
      );

      try {
        const r = spawnSync(process.execPath, [path.join(ROOT, 'eyeling.js'), leftPath, rightPath, rulePath], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          maxBuffer: DEFAULT_MAX_BUFFER,
        });
        if (r.error) throw r.error;
        if (r.status !== 0) {
          const err = new Error(`CLI failed with exit ${r.status}`);
          err.code = r.status;
          err.stdout = r.stdout;
          err.stderr = r.stderr;
          throw err;
        }
        return r.stdout;
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
    notExpect: [/^:bad\s+:merged\s+true\s*\./m],
  },
  {
    name: '71 API multi-source: reason() accepts source list input',
    run() {
      return reason(
        { proofComments: false },
        {
          sources: [
            '@prefix : <http://example.org/> .\n:Socrates a :Man .\n',
            '@prefix : <http://example.org/> .\n{ ?x a :Man } => { ?x a :Mortal } .\n',
          ],
        },
      );
    },
    expect: [/:(?:Socrates)\s+a\s+:(?:Mortal)\s*\./],
  },
  {
    name: '72 API multi-source: reasonStream() accepts source list input',
    run() {
      const result = reasonStream(
        {
          sources: [
            '@prefix : <http://example.org/> .\n:Socrates a :Man .\n',
            '@prefix : <http://example.org/> .\n{ ?x a :Man } => { ?x a :Mortal } .\n',
          ],
        },
        { proof: false },
      );
      return result.closureN3;
    },
    expect: [/:(?:Socrates)\s+a\s+:(?:Mortal)\s*\./],
  },
  {
    name: 'regression: log:semantics body alpha-renaming does not refire blank-head rule forever',
    async run() {
      const os = require('node:os');
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'eyeling-alpha-fire-'));
      const mainPath = path.join(tmp, 'main.n3');
      const examplePath = path.join(tmp, 'example.n3');

      fs.writeFileSync(
        mainPath,
        `@prefix log: <http://www.w3.org/2000/10/swap/log#> .
@prefix : <urn:test#>.

<> :facts <./example.n3> .

{ ?X :load ?S } <= { <> :facts ?F . ?F log:semantics ?S . }.

{ ?This :load ?S . } => { [] a :Test . }.
`,
        'utf8',
      );

      fs.writeFileSync(
        examplePath,
        `@prefix : <urn:test#>.
{ ?A :p ?B } <= { ?A :q ?B }.
`,
        'utf8',
      );

      try {
        const r = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'eyeling.cjs'), mainPath], {
          cwd: ROOT,
          encoding: 'utf8',
          maxBuffer: DEFAULT_MAX_BUFFER,
          timeout: 5000,
        });

        if (r.error) throw r.error;
        assert.equal(r.status, 0, r.stderr || `unexpected exit ${r.status}`);
        mustOccurExactly(r.stdout, /^_:sk_\d+\s+a\s+:Test\s*\.$/gm, 1, 'expected exactly one derived :Test witness');
        return r.stdout;
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
  },
  {
    name: 'regression: unrelated blank bindings must not block alpha-equivalent quoted-formula matches',
    opt: { proofComments: false },
    input: `@prefix log: <http://www.w3.org/2000/10/swap/log#> .
@prefix rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> .
@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#>.
@prefix : <http://example.org/ns#> .

{
    _:b1 a :Mortal .
} :because {
    :Socrates a :Human .
    :Human rdfs:subClassOf :Mortal .
} .

<> :step {
  [ a :Mortal ].
}.

{
   ?A :step ?B .
   ?B log:includes { ?S ?P ?O }.
   { _:b2 a :Mortal } :because ?Y.
}
=>
{
  :test :is true .
}.
`,
    expect: [/^:test\s+:is\s+true\s*\./m],
  },

  {
    name: 'RDF 1.2 triple terms require explicit RDF compatibility mode',
    opt: { proofComments: false },
    input: `VERSION "1.2"
@prefix : <http://example.org/triple-terms#> .
@prefix rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> .

:observation rdf:reifies <<( :sensor :reports :overheating )>> .
`,
    expectError: true,
  },

  {
    name: 'RDF 1.2 triple terms are accepted in RDF compatibility mode',
    opt: { proofComments: false, rdf: true },
    input: `VERSION "1.2"
@prefix : <http://example.org/triple-terms#> .
@prefix rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> .

:observation rdf:reifies <<( :sensor :reports :overheating )>> .
:overheating :requires :inspection .

{
  ?observation rdf:reifies <<( ?device :reports ?condition )>> .
  ?condition :requires ?action .
} => {
  ?observation :entails <<( ?device :needs ?action )>> .
} .
`,
    expect: [/:observation\s+:entails\s+<<\(\s+:sensor\s+:needs\s+:inspection\s*\)>>\s*\./m],
  },

  {
    name: 'RDF mode rejects object lists inside RDF 1.2 triple terms',
    opt: { proofComments: false, rdf: true },
    input: `VERSION "1.2"
@prefix : <http://example.org/ns#> .
@prefix coll: <http://example.org/collection#> .

:climateDataset coll:contains
  <<( :asiaDataset coll:contains
      <<( :China :avgTemp :18C )>>,
      <<( :Thailand :avgTemp :20C )>>
  )>> .
`,
    expectError: true,
  },

  {
    name: 'RDF mode accepts PREFIX and reified triple terms with reifiers',
    opt: { proofComments: false, rdf: true },
    input: `VERSION "1.2"

PREFIX : <http://www.example.org/>
@prefix log: <http://www.w3.org/2000/10/swap/log#> .

<<:employee38 :jobTitle "Assistant Designer" ~ _:id>> :accordingTo :employee22 .

{ ?S ?P ?O } log:query { ?S ?P ?O } .
`,
    expect: [
      /<<\(\s*:employee38\s+:jobTitle\s+"Assistant Designer"\s*\)>>\s+:accordingTo\s+:employee22\s*\./m,
      /_:id\s+(?:rdf:reifies|<http:\/\/www\.w3\.org\/1999\/02\/22-rdf-syntax-ns#reifies>)\s+<<\(\s*:employee38\s+:jobTitle\s+"Assistant Designer"\s*\)>>\s*\./m,
    ],
  },

  {
    name: 'RDF mode accepts RDF 1.2 annotation syntax after objects',
    opt: { proofComments: false, rdf: true },
    input: `VERSION "1.2"

PREFIX : <http://example.com/>
PREFIX xsd: <http://www.w3.org/2001/XMLSchema#>

:a :name "Alice" ~ :t {| :statedBy :bob ; :recorded "2021-07-07"^^xsd:date |} .

@prefix log: <http://www.w3.org/2000/10/swap/log#>.

{ ?S ?P ?O } log:query { ?S ?P ?O }.
`,
    expect: [
      /:a\s+:name\s+"Alice"\s*\./m,
      /:t\s+(?:rdf:reifies|<http:\/\/www\.w3\.org\/1999\/02\/22-rdf-syntax-ns#reifies>)\s+<<\(\s*:a\s+:name\s+"Alice"\s*\)>>\s*\./m,
      /:t\s+:statedBy\s+:bob\s*\./m,
      /:t\s+:recorded\s+"2021-07-07"\^\^xsd:date\s*\./m,
    ],
  },

  {
    name: 'RDF mode serializes only valid triple terms as RDF 1.2 triple terms',
    opt: { proofComments: false, rdf: true },
    input: `@prefix log: <http://www.w3.org/2000/10/swap/log#> .
@prefix math: <http://www.w3.org/2000/10/swap/math#> .
@prefix rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> .
@prefix : <http://example.org/ns#> .

{
  (1 3) math:sum ?X .
}
=>
{
  <<(?X a :Answer)>> a :Result.
}.
`,
    expect: [/\{\s*4\s+a\s+:Answer\s*\.\s*\}\s+a\s+:Result\s*\./m],
    notExpect: [/<<\(\s*4\s+a\s+:Answer\s*\)>>/m],
  },

  {
    name: 'RDF dataset named graphs round-trip as TriG in RDF compatibility mode',
    opt: { proofComments: false, rdf: true },
    input: `VERSION "1.2"
@prefix : <http://example.org/dataset#> .
@prefix log: <http://www.w3.org/2000/10/swap/log#> .
@prefix rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> .

# Ordinary TriG default-graph triples remain ordinary N3 facts.
:sensor :reports :overheating .
:overheating :requires :inspection .

# A TriG named graph block is accepted and normalized to a graph term.
:factoryDataset {
  :observation rdf:reifies <<( :sensor :reports :overheating )>> .
}

{
  :sensor :reports ?condition .
  ?condition :requires ?action .
} => {
  :workOrder :entails <<( :sensor :needs ?action )>> .
  :audit log:nameOf {
    :workOrder :basedOn :factoryDataset .
  } .
} .
`,
    expect: [
      /:workOrder\s+:entails\s+<<\(\s+:sensor\s+:needs\s+:inspection\s*\)>>\s*\./m,
      /:audit\s+\{[\s\S]*:workOrder\s+:basedOn\s+:factoryDataset\s*\.[\s\S]*\}/m,
    ],
  },
  {
    name: 'RDF mode replays RDF 1.2 message logs into eymsg envelopes',
    opt: { proofComments: false, rdf: true },
    input: {
      sources: [
        {
          label: 'rules.n3',
          text: `@prefix : <http://example.org/msgtest#>.
@prefix eymsg: <https://eyereasoner.github.io/eyeling/vocab/message#>.
@prefix log: <http://www.w3.org/2000/10/swap/log#>.
@prefix list: <http://www.w3.org/2000/10/swap/list#>.

{
  ?S a eymsg:RDFMessageStream;
    eymsg:messageCount ?Count;
    eymsg:orderedEnvelopes ?Envelopes;
    eymsg:firstEnvelope ?First.
  ?Envelopes list:length ?Len.
  ?First eymsg:nextEnvelope ?Second.
  ?Second eymsg:nextEnvelope ?Third;
    eymsg:payloadKind eymsg:empty.
  ?First eymsg:payloadGraph ?P1.
  ?P1 log:nameOf ?G1.
  ?G1 log:includes { ?B1 :value 1. }.
  ?Third eymsg:payloadGraph ?P3.
  ?P3 log:nameOf ?G3.
  ?G3 log:includes { ?B3 :value 2. }.
} log:query {
  :result :messageCount ?Count;
    :listLength ?Len;
    :empty ?Second;
    :firstBlank ?B1;
    :thirdBlank ?B3.
}.
`,
        },
        {
          label: 'message-log.trig',
          text: `VERSION "1.2-messages"
@prefix : <http://example.org/msgtest#> .
_:b :value 1 .
MESSAGE
# empty message
MESSAGE
_:b :value 2 .
`,
        },
      ],
    },
    expect: [
      /:result\s+:messageCount\s+"3"\^\^xsd:integer\s*\./m,
      /:result\s+:listLength\s+3\s*\./m,
      /:result\s+:empty\s+<urn:eyeling:message-log:[0-9a-f]+#m002>\s*\./m,
      /:result\s+:firstBlank\s+_:src2_eyeling_m001_b\s*\./m,
      /:result\s+:thirdBlank\s+_:src2_eyeling_m003_b\s*\./m,
    ],
  },

  {
    name: 'RDF message fast path handles line-oriented nested collections',
    opt: { proofComments: false, rdf: true },
    input: {
      sources: [
        {
          label: 'rules.n3',
          text: `@prefix : <http://example.org/msgtest#>.
@prefix eymsg: <https://eyereasoner.github.io/eyeling/vocab/message#>.
@prefix log: <http://www.w3.org/2000/10/swap/log#>.
@prefix list: <http://www.w3.org/2000/10/swap/list#>.

{
  ?Envelope eymsg:payloadGraph ?Payload.
  ?Payload log:nameOf ?G.
  ?G log:includes { ?Record :record ?Fields. }.
  ?Fields list:length ?Len.
} log:query {
  ?Envelope :fieldCount ?Len.
}.
`,
        },
        {
          label: 'message-log.nt',
          text: `VERSION "1.2-messages"
@prefix : <http://example.org/msgtest#> .
<http://example.org/record/1> a :Record.
<http://example.org/record/1> :record (("001" "_" "_" "_" "42") ("245" "1" "0" "a" "Title, with comma")) .
MESSAGE
<http://example.org/record/2> a :Record.
<http://example.org/record/2> :record (("001" "_" "_" "_" "43")) .
`,
        },
      ],
    },
    expect: [
      /<urn:eyeling:message-log:[0-9a-f]+#m001>\s+:fieldCount\s+2\s*\./m,
      /<urn:eyeling:message-log:[0-9a-f]+#m002>\s+:fieldCount\s+1\s*\./m,
    ],
  },


  {
    name: 'regression: user variable ?_b1 cannot capture lifted blank-node internals',
    opt: { proofComments: false },
    input: `@prefix rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> .
@prefix : <http://example.org/> .

:test :value (6).

{
    :test :value [
        rdf:first 6;
        rdf:rest rdf:nil].
}
=>
{
    ?_b1 a :test
}.

{
    ?What a :test .
} => { :test :is false }.
`,
    // API output contains newly derived triples only; the input fact is not echoed.
    check(out) {
      assert.equal(out, '');
    },
    notExpect: [/\(6\)\s+a\s+:test\s*\./m, /:test\s+:is\s+false\s*\./m],
  },

  {
    name: 'public parseN3Text export supports reusable pre-parsed rules',
    async run() {
      assert.equal(parseN3Text, parseN3TextBundle);
      const parsed = parseN3Text(`
        { ?s <http://example.org/p> ?o }
          => { ?s <http://example.org/q> ?o } .
      `, { keepSourceArtifacts: false });

      assert.equal(parsed.frules.length, 1);
      assert.equal(parsed.tokens, undefined);
      assert.equal(parsed.text, undefined);

      const result = reasonStream({
        n3: '<http://example.org/a> <http://example.org/p> <http://example.org/b> .',
        rules: parsed.frules,
      });
      assert.match(result.closureN3, /<http:\/\/example\.org\/a>\s+<http:\/\/example\.org\/q>\s+<http:\/\/example\.org\/b>/);
      return '';
    },
    check(out) {
      assert.equal(out, '');
    },
  },

  {
    name: '247 streamed forward body: every join solution is emitted',
    opt: { proofComments: false },
    input: `
@prefix : <http://example.org/> .

{ ?x :b1 ?z . ?z :b2 ?y } => { ?x :a ?y } .

:x1 :b1 :m1 . :x1 :b1 :m2 . :x2 :b1 :m1 .
:m1 :b2 :y1 . :m1 :b2 :y2 . :m2 :b2 :y1 .
`,
    check(out) {
      assert.deepEqual(derivedWith(out, ':a'), [
        ':x1 :a :y1 .',
        ':x1 :a :y2 .',
        ':x2 :a :y1 .',
        ':x2 :a :y2 .',
      ]);
    },
  },
  {
    name: '248 streamed forward body: transitive closure is complete and terminates',
    opt: { proofComments: false },
    input: `
@prefix : <http://example.org/> .

{ ?a :p ?b . ?b :p ?c } => { ?a :p ?c } .

:n1 :p :n2 . :n2 :p :n3 . :n3 :p :n4 . :n4 :p :n5 .
`,
    check(out) {
      assert.deepEqual(derivedWith(out, ':p'), [
        ':n1 :p :n3 .',
        ':n1 :p :n4 .',
        ':n1 :p :n5 .',
        ':n2 :p :n4 .',
        ':n2 :p :n5 .',
        ':n3 :p :n5 .',
      ]);
    },
  },
  {
    name: '249 streamed forward body: a fuse over a join still triggers (expect exit 65)',
    opt: { proofComments: false },
    input: `
@prefix : <http://example.org/> .

{ ?x :b1 ?z . ?z :b2 ?y } => false .

:x1 :b1 :m1 .
:m1 :b2 :y1 .
`,
    expectErrorCode: 65,
  },
  {
    name: '250 streamed forward body: a fuse whose join has no solution does not trigger',
    opt: { proofComments: false },
    input: `
@prefix : <http://example.org/> .

{ ?x :b1 ?z . ?z :b2 ?y } => false .
{ ?x :b1 ?z } => { ?x :reached ?z } .

:x1 :b1 :m1 .
:m2 :b2 :y1 .
`,
    check(out) {
      assert.deepEqual(derivedWith(out, ':reached'), [':x1 :reached :m1 .']);
    },
  },
  {
    name: '251 streamed forward body: notIncludes beside a join sees the store as the rule found it',
    opt: { proofComments: false },
    input: `
@prefix : <http://example.org/> .
@prefix log: <http://www.w3.org/2000/10/swap/log#> .

{ ?x :b1 ?z . ?z :b2 ?y . ?f log:notIncludes { ?x :blocked true } } => { ?x :a ?y } .

:x1 :b1 :m1 . :x2 :b1 :m1 .
:m1 :b2 :y1 . :m1 :b2 :y2 .
:x2 :blocked true .
`,
    check(out) {
      assert.deepEqual(derivedWith(out, ':a'), [':x1 :a :y1 .', ':x1 :a :y2 .']);
    },
  },
  {
    name: '252 regression: graph patterns match when substitution merges their statements',
    // Formulas are sets: with ?x = :a the pattern is { :a :p :c }.
    opt: { proofComments: false },
    input: `
@prefix : <http://example.org/> .
@prefix log: <http://www.w3.org/2000/10/swap/log#> .

:e :g { :a :p :c } . :d :g { :a :p :c . :b :p :c } . :z :g {} .
{ :e :g { ?x :p :c . :a :p :c } } => { :pattern :x ?x } .
{ :e :g ?g . ?g log:equalTo { ?x :p :c . :a :p :c } } => { :equal :x ?x } .
{ :d :g { ?x :p :c . :a :p :c } } => { :both :x ?x } .
{ :d :g { ?x :p :c } } => { :bad :one ?x } .
{ :e :g { ?x :p :c . :a :p :c . :a :q :c } } => { :bad :extra ?x } .
{ :z :g { ?x :p :c } } => { :bad :empty :z } .
`,
    check(out) {
      const s = String(out);
      assert.match(s, /:pattern\s+:x\s+:a\s*\./);
      assert.match(s, /:equal\s+:x\s+:a\s*\./);
      assert.match(s, /:both\s+:x\s+:b\s*\./);
      assert.doesNotMatch(s, /:bad/);
    },
  },
  {
    name: '253 regression: quoted graphs keep literal lexical identity',
    // Inside a quoted graph "01"^^xsd:integer is not 1, while the shorthand 1
    // is "1"^^xsd:integer. Outside graph terms numbers still compare by value.
    opt: { proofComments: false },
    input: `
@prefix : <http://example.org/> .
@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .
@prefix math: <http://www.w3.org/2000/10/swap/math#> .

:n :g { :a :p 1 . :a :q true . :a :r "x" . :a :s 1.0 } .
{ :n :g { :a :p "1"^^xsd:integer . :a :q "true"^^xsd:boolean . :a :r "x"^^xsd:string . :a :s 1.0 } } => { :ok :same :terms } .
{ :n :g { :a :p "01"^^xsd:integer . :a :q true . :a :r "x" . :a :s 1.0 } } => { :bad :integer :ground } .
{ :n :g { ?x :p "01"^^xsd:integer . :a :q true . :a :r "x" . :a :s 1.0 } } => { :bad :integer ?x } .
{ :n :g { :a :p 1 . :a :q "1"^^xsd:boolean . :a :r "x" . :a :s 1.0 } } => { :bad :boolean :ground } .
{ :n :g { :a :p 1 . :a :q true . :a :r "x" . :a :s 1.00 } } => { :bad :decimal :ground } .
{ :n :g { :a :p ?x . :a :q true . :a :r "x" . :a :s 1.0 } . ?x math:equalTo 1.0 } => { :ok :outside :value } .
`,
    check(out) {
      const s = String(out);
      assert.match(s, /:ok\s+:same\s+:terms\s*\./);
      assert.match(s, /:ok\s+:outside\s+:value\s*\./);
      assert.doesNotMatch(s, /:bad/);
    },
  },
  {
    name: '254 in-process reasonStream: a fuse throws a catchable error instead of exiting the host process',
    // Library callers embed reasonStream() in larger pipelines. A fuse must
    // surface as an exception carrying code 65, not as process.exit(65).
    // Runs in a child so a regression cannot take the test runner down.
    run: async () => {
      const childCode = `
        const { reasonStream } = require(${JSON.stringify(path.join(ROOT, 'eyeling.js'))});
        try {
          reasonStream('@prefix : <http://example.org/> .\\n:a :p :b .\\n{ ?x :p ?y } => false .', {});
          process.stdout.write('no-throw');
        } catch (e) {
          process.stdout.write('caught:' + (e && e.code));
        }
        process.exit(0);
      `;
      const r = spawnSync(process.execPath, ['-e', childCode], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      return { status: r.status, stdout: r.stdout };
    },
    check(out) {
      assert.equal(out.status, 0, `host process exited with ${out.status}`);
      assert.equal(out.stdout, 'caught:65');
    },
  },
  {
    name: '255 rdfjs closureQuads keep language tags',
    // "Hallo"@nl must become an RDF-JS literal with language "nl" and datatype
    // rdf:langString, both for input facts and for derived facts.
    run: async () =>
      reasonStream(
        `
<http://example.org/a> <http://example.org/label> "Hallo"@nl .
<http://example.org/a> <http://example.org/n> "5"^^<http://www.w3.org/2001/XMLSchema#integer> .
{ ?s <http://example.org/label> ?o } => { ?s <http://example.org/derivedLabel> ?o } .
`,
        { rdfjs: true, includeInputFactsInClosure: true },
      ).closureQuads,
    check(quads) {
      const byPredicate = (p) => quads.filter((q) => q.predicate.value === `http://example.org/${p}`);
      for (const p of ['label', 'derivedLabel']) {
        const [q] = byPredicate(p);
        assert.ok(q, `missing quad for :${p}`);
        assert.equal(q.object.termType, 'Literal');
        assert.equal(q.object.value, 'Hallo');
        assert.equal(q.object.language, 'nl', `:${p} lost its language tag`);
        assert.equal(q.object.datatype.value, 'http://www.w3.org/1999/02/22-rdf-syntax-ns#langString');
      }
      const [n] = byPredicate('n');
      assert.equal(n.object.datatype.value, 'http://www.w3.org/2001/XMLSchema#integer');
    },
  },
  {
    name: '256 closureN3 with input facts declares every prefix it uses',
    // The rendered closure must be a standalone document: abbreviating a typed
    // literal to xsd:integer requires an xsd prefix declaration.
    run: async () =>
      reasonStream(
        `
<http://example.org/a> <http://example.org/n> "5"^^<http://www.w3.org/2001/XMLSchema#integer> .
{ ?s <http://example.org/n> ?o } => { ?s <http://example.org/m> ?o } .
`,
        { includeInputFactsInClosure: true },
      ).closureN3,
    check(out) {
      const s = String(out);
      const used = new Set([...s.matchAll(/(?<![<\w:])([A-Za-z][\w-]*):(?=[A-Za-z_])/g)].map((m) => m[1]));
      for (const p of used) {
        assert.match(s, new RegExp(`(@prefix|PREFIX)\\s+${p}:`, 'i'), `prefix ${p}: used but not declared in:\n${s}`);
      }
    },
  },
  {
    name: '257 syntax: prefixed names allow consecutive internal dots and escaped final dots',
    run() {
      const { triples } = parseN3Text(String.raw`
@prefix : <http://example.org/> .
@prefix a..b: <http://example.org/other/> .
:s..2 :p..2 :o..2.
a..b:s :p :o\..
`);
      assert.deepEqual(triples.map(({ s, p, o }) => [s.value, p.value, o.value]), [
        [EX + 's..2', EX + 'p..2', EX + 'o..2'],
        [EX + 'other/s', EX + 'p', EX + 'o.'],
      ]);
      for (const object of [':..o.', ':o..']) {
        assert.throws(() => parseN3Text(`@prefix : <${EX}> .\n:s :p ${object}`), { name: 'N3SyntaxError' });
      }
    },
  },
  {
    name: '258 syntax: compact prefixed resource paths expand in either direction',
    run() {
      const fam = 'http://www.daml.example.org/2001/03/fam#';
      const baseIri = 'https://w3c.github.io/N3/tests/N3Tests/cwm_syntax/path1.n3';
      const ns = new URL('foo.n3#', baseIri).href;
      const input = `@prefix fam: <${fam}> .\n@prefix : <foo.n3#> .\n`;
      const { triples } = parseN3Text(input + ':albert!fam:mother fam:sister :auntieAnne .', { baseIri });
      assert.equal(triples.length, 2);
      const [step, statement] = triples;
      assert.deepEqual([step.s.value, step.p.value], [ns + 'albert', fam + 'mother']);
      assert.equal(step.o.blankNodeKind, 'unlabeled');
      assert.equal(statement.s.label, step.o.label);
      assert.deepEqual([statement.p.value, statement.o.value], [fam + 'sister', ns + 'auntieAnne']);

      const reverse = parseN3Text(input + ':alice :knows :bob^fam:father.', { baseIri }).triples;
      assert.equal(reverse.length, 2);
      assert.equal(reverse[0].s.blankNodeKind, 'unlabeled');
      assert.deepEqual([reverse[0].p.value, reverse[0].o.value], [fam + 'father', ns + 'bob']);
      assert.equal(reverse[1].o.label, reverse[0].s.label);

      const escaped = parseN3Text(input + String.raw`:alice :label :a\!b .`, { baseIri }).triples;
      assert.equal(escaped.length, 1);
      assert.equal(escaped[0].o.value, ns + 'a!b');
    },
  },
  {
    name: '259 syntax: path steps mint fresh blank nodes alongside source labels',
    run() {
      const { triples } = parseN3Text(`@prefix : <${EX}> .\n:s!:p!:q :r _:b1 .`);
      assert.equal(triples.length, 3);
      const [first, second, statement] = triples;
      assert.equal(first.o.blankNodeKind, 'unlabeled');
      assert.equal(second.o.blankNodeKind, 'unlabeled');
      assert.equal(statement.o.label, '_:b1');
      assert.equal(first.o.label, second.s.label);
      assert.equal(second.o.label, statement.s.label);
      assert.equal(new Set([first.o.label, second.o.label, statement.o.label]).size, 3);
    },
  },
  {
    name: '260 syntax: inverse markers and hyphen-leading IRI references are distinct',
    run() {
      const baseIri = 'https://w3c.github.io/N3/tests/N3Tests/new_syntax/inverted_properties.n3';
      const iri = (name) => new URL(name, baseIri).href;
      for (const [predicate, expected] of [
        ['<-<-p>', ['-o', '-p', '-s']],
        ['<- <-p>', ['-o', '-p', '-s']],
        ['<-p>', ['-s', '-p', '-o']],
        ['<-:p', ['-o', '#p', '-s']],
        ['<- :p', ['-o', '#p', '-s']],
      ]) {
        const { triples } = parseN3Text(`@prefix : <#> .\n<-s> ${predicate} <-o>.`, { baseIri });
        assert.deepEqual(triples.map(({ s, p, o }) => [s.value, p.value, o.value]), [expected.map(iri)]);
      }
      for (const invalid of ['<bad iri>', '<bad<iri>']) {
        assert.throws(() => parseN3Text(`<-s> ${invalid} <-o>.`, { baseIri }), { name: 'N3SyntaxError' });
      }
    },
  },
  {
    name: '261 a stored rule has its own variable when read by a rule using that name',
    opt: { proofComments: false },
    input: `
@prefix log: <http://www.w3.org/2000/10/swap/log#> .
@prefix : <http://example.org/ns#> .
:reading :rule { { ?x a :Cat } => { ?x a :Animal } }.
{
  :reading :rule ?x .
  ( { :Koko a :Cat } ?x ) log:conjunction ?all.
  ?all log:conclusion ?result.
  ?result log:includes { :Koko a :Animal }.
}
=>
{
  :passed :my :test.
}.
    `,
    check(out) {
      mustMatch(out, /:passed :my :test \./);
    },
  },
  {
    name: 'API empty input returns empty output',
    opt: { proofComments: false },
    input: '',
    check(out) {
      assert.equal(out, '');
    },
  },
];


let passed = 0;
let failed = 0;

(async function main() {
  const suiteStart = Date.now();
  info(`Running ${cases.length} API tests (independent of examples/)`);

  for (const [index, tc] of cases.entries()) {
    const testNr = index + 1;
    const testName = unnumberedName(tc.name);
    const start = msNow();
    try {
      const out = typeof tc.run === 'function' ? await tc.run() : reasonQuiet(tc.opt, tc.input);

      if (tc.expectErrorCode != null || tc.expectError) {
        throw new Error(`Expected an error, but reason() returned output:\n${out}`);
      }

      for (const re of tc.expect || []) mustMatch(out, re, `${testName}: missing expected pattern ${re}`);
      for (const re of tc.notExpect || []) mustNotMatch(out, re, `${testName}: unexpected pattern ${re}`);

      if (typeof tc.check === 'function') tc.check(out, tc);

      const dur = msNow() - start;
      pass(testNr, testName, dur);
      passed++;
    } catch (e) {
      const dur = msNow() - start;

      if (tc.expectErrorCode != null) {
        if (e && typeof e === 'object' && 'code' in e && e.code === tc.expectErrorCode) {
          pass(testNr, `${testName} (expected exit ${tc.expectErrorCode})`, dur);
          passed++;
          continue;
        }
        failResult(testNr, testName, dur);
        detail(
          `Expected exit code ${tc.expectErrorCode}, got: ${e && e.code != null ? e.code : 'unknown'}\n${
            e && e.stderr ? e.stderr : e && e.stack ? e.stack : String(e)
          }`,
        );
        failed++;
        continue;
      }

      if (tc.expectError) {
        pass(testNr, `${testName} (expected error)`, dur);
        passed++;
        continue;
      }

      failResult(testNr, testName, dur);
      detail(e && e.stack ? e.stack : String(e));
      failed++;
    }
  }

  console.log('');
  const suiteMs = Date.now() - suiteStart;
  info(`Total elapsed: ${suiteMs} ms (${(suiteMs / 1000).toFixed(2)} s)`);

  if (failed === 0) {
    info(`All API tests passed (${passed}/${cases.length})`);
    process.exit(0);
  } else {
    info(`Some API tests failed (${passed}/${cases.length})`);
    process.exit(1);
  }
})();
