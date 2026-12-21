/* step-core.js — ISO 10303-21 parser/serializer, assembly + transform editing,
   and an AP242 composites reader (CAx-IF Recommended Practices, Composites V4.2–V4.4).
   Works in the browser (window.StepCore) and in Node (module.exports). */
(function (root) {
'use strict';

/* ------------------------------------------------------------------ */
/* Part 21 scanning                                                    */
/* ------------------------------------------------------------------ */

// Split text into ';'-terminated statements, honouring 'strings' and /* comments */.
function splitStatements(text) {
  const out = []; let cur = []; let i = 0; const n = text.length; let inStr = false;
  let start = 0;
  while (i < n) {
    const c = text.charCodeAt(i);
    if (inStr) {
      if (c === 39) { if (text.charCodeAt(i + 1) === 39) i++; else inStr = false; }
      i++; continue;
    }
    if (c === 39) { inStr = true; i++; continue; }
    if (c === 47 && text.charCodeAt(i + 1) === 42) {            // /* ... */
      cur.push(text.slice(start, i));
      const e = text.indexOf('*/', i + 2);
      i = e < 0 ? n : e + 2; start = i; continue;
    }
    if (c === 59) {                                              // ;
      cur.push(text.slice(start, i));
      out.push(cur.join('').trim()); cur = []; start = i + 1;
    }
    i++;
  }
  cur.push(text.slice(start));
  const tail = cur.join('').trim();
  if (tail) out.push(tail);
  return out;
}

// Names of the parts of an entity body: "PRODUCT(...)" -> ['PRODUCT'], "(A() B(..))" -> ['A','B'].
function quickNames(rhs) {
  const names = []; const n = rhs.length; let i = 0;
  while (i < n && rhs.charCodeAt(i) <= 32) i++;
  const complex = rhs[i] === '(';
  let depth = 0, inStr = false;
  for (; i < n; i++) {
    const c = rhs.charCodeAt(i);
    if (inStr) { if (c === 39) { if (rhs.charCodeAt(i + 1) === 39) i++; else inStr = false; } continue; }
    if (c === 39) { inStr = true; continue; }
    if (c === 40) { depth++; continue; }
    if (c === 41) { depth--; continue; }
    const want = complex ? 1 : 0;
    if (depth === want && ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95)) {
      let j = i; while (j < n) { const d = rhs.charCodeAt(j); if ((d >= 65 && d <= 90) || (d >= 97 && d <= 122) || d === 95 || (d >= 48 && d <= 57)) j++; else break; }
      let k = j; while (k < n && rhs.charCodeAt(k) <= 32) k++;
      if (rhs[k] === '(') names.push(rhs.slice(i, j).toUpperCase());
      i = j - 1;
    }
    if (!complex && names.length) break;
  }
  return names;
}

/* ------------------------------------------------------------------ */
/* Parameter parser                                                    */
/* ------------------------------------------------------------------ */

const TOK = /\s*(?:('(?:[^']|'')*')|(#\d+)|(\.[A-Za-z_][A-Za-z0-9_]*\.)|([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)|([A-Za-z_][A-Za-z0-9_]*)|([(),$*=])|("[0-9A-F]*"))/y;

function tokenize(s) {
  const toks = []; TOK.lastIndex = 0; let m;
  while (TOK.lastIndex < s.length) {
    const at = TOK.lastIndex;
    m = TOK.exec(s);
    if (!m) { if (/^\s*$/.test(s.slice(at))) break; throw new Error('Unexpected character near: ' + s.slice(at, at + 20)); }
    if (m[1] !== undefined) toks.push({ t: 'str', v: m[1].slice(1, -1) });
    else if (m[2]) toks.push({ t: 'ref', v: +m[2].slice(1) });
    else if (m[3]) toks.push({ t: 'enum', v: m[3].slice(1, -1) });
    else if (m[4] !== undefined) toks.push({ t: 'num', v: m[4] });
    else if (m[5]) toks.push({ t: 'kw', v: m[5].toUpperCase() });
    else if (m[6]) toks.push({ t: m[6] });
    else if (m[7]) toks.push({ t: 'bin', v: m[7] });
  }
  return toks;
}

function parseBody(rhs) {
  const toks = tokenize(rhs); let p = 0;
  const peek = () => toks[p]; const next = () => toks[p++];
  function value() {
    const t = next(); if (!t) throw new Error('Unexpected end of entity');
    switch (t.t) {
      case 'str': return { k: 'str', v: t.v };
      case 'ref': return { k: 'ref', v: t.v };
      case 'enum': return { k: 'enum', v: t.v };
      case 'num': return { k: 'num', v: t.v };
      case 'bin': return { k: 'bin', v: t.v };
      case '$': return { k: 'null' };
      case '*': return { k: 'star' };
      case '(': { const v = list(); return { k: 'list', v }; }
      case 'kw': { if (peek() && peek().t === '(') { next(); const a = list(); return { k: 'typed', name: t.v, args: a }; } throw new Error('Keyword without parameters: ' + t.v); }
      default: throw new Error('Unexpected token ' + t.t);
    }
  }
  function list() {                   // after '(' ; consumes ')'
    const a = [];
    if (peek() && peek().t === ')') { next(); return a; }
    for (;;) {
      a.push(value());
      const t = next();
      if (!t) throw new Error('Missing )');
      if (t.t === ')') return a;
      if (t.t !== ',') throw new Error('Expected , or )');
    }
  }
  const parts = [];
  if (peek() && peek().t === '(') {   // complex
    next();
    while (peek() && peek().t !== ')') {
      const k = next(); if (k.t !== 'kw') throw new Error('Expected entity name in complex instance');
      if (!peek() || peek().t !== '(') throw new Error('Expected ( after ' + k.v); next();
      parts.push({ name: k.v, args: list() });
    }
    if (!peek()) throw new Error('Missing ) in complex instance'); next();
  } else {
    const k = next(); if (!k || k.t !== 'kw') throw new Error('Expected entity name');
    if (!peek() || peek().t !== '(') throw new Error('Expected ( after ' + k.v); next();
    parts.push({ name: k.v, args: list() });
  }
  if (p < toks.length) throw new Error('Unexpected text after entity');
  return { parts };
}

function ser(v) {
  switch (v.k) {
    case 'str': return "'" + v.v + "'";
    case 'ref': return '#' + v.v;
    case 'enum': return '.' + v.v + '.';
    case 'num': case 'bin': return v.v;
    case 'null': return '$';
    case 'star': return '*';
    case 'list': return '(' + v.v.map(ser).join(',') + ')';
    case 'typed': return v.name + '(' + v.args.map(ser).join(',') + ')';
  }
  return '';
}
function serBody(ast) {
  const ps = ast.parts.map(p => p.name + '(' + p.args.map(ser).join(',') + ')');
  return ast.parts.length > 1 ? '(' + ps.join('') + ')' : ps[0];
}

/* value helpers */
const S = v => ({ k: 'str', v: String(v).replace(/'/g, "''") });
const R = id => ({ k: 'ref', v: id });
const N = x => ({ k: 'num', v: fmtNum(x) });
const NUL = { k: 'null' };
function fmtNum(x) {
  let s = String(+Number(x).toPrecision(12));
  if (/e/i.test(s)) { s = s.replace(/^(-?\d+)(e)/i, '$1.e').replace(/e\+?/i, 'E'); return s; }
  if (s.indexOf('.') < 0) s += '.';
  return s;
}
function decodeStr(s) {
  return s.replace(/''/g, "'")
    .replace(/\\X2\\((?:[0-9A-Fa-f]{4})+)\\X0\\/g, (_, h) => h.match(/..../g).map(x => String.fromCharCode(parseInt(x, 16))).join(''))
    .replace(/\\X\\([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

/* ------------------------------------------------------------------ */
/* Model                                                               */
/* ------------------------------------------------------------------ */

class StepModel {
  constructor(text) { this.parse(text); }

  parse(text) {
    const stmts = splitStatements(text);
    this.header = []; this.entities = new Map(); this.order = []; this.errors = [];
    let section = '';
    for (const st of stmts) {
      const u = st.replace(/\s+/g, ' ');
      if (/^ISO-10303-21$/i.test(u)) continue;
      if (/^END-ISO-10303-21$/i.test(u)) continue;
      if (/^HEADER$/i.test(u)) { section = 'H'; continue; }
      if (/^DATA\b/i.test(u) && section !== 'D') { section = 'D'; continue; }
      if (/^ENDSEC$/i.test(u)) { section = ''; continue; }
      if (section === 'H') this.header.push(st);
      else if (section === 'D') {
        const m = /^#(\d+)\s*=\s*([\s\S]*)$/.exec(st);
        if (!m) { this.errors.push('Unrecognised statement: ' + st.slice(0, 60)); continue; }
        const id = +m[1];
        if (this.entities.has(id)) this.errors.push('Duplicate id #' + id);
        else this.order.push(id);
        this.entities.set(id, { id, rhs: m[2].trim(), names: null, ast: null });
      }
    }
    this._byType = null; this._rev = null;
  }

  get size() { return this.entities.size; }
  has(id) { return this.entities.has(id); }
  ent(id) { return this.entities.get(id); }
  names(id) { const e = this.entities.get(id); if (!e) return []; return e.names || (e.names = quickNames(e.rhs)); }
  typeLabel(id) { return this.names(id).join('+') || '?'; }
  ast(id) { const e = this.entities.get(id); if (!e) return null; return e.ast || (e.ast = parseBody(e.rhs)); }
  isA(id, name) { return this.names(id).includes(name); }
  /** args of the named part; for a single-part entity with another (sub)type name, that part's args. */
  args(id, name) {
    let a; try { a = this.ast(id); } catch (e) { return null; }
    if (!a) return null;
    const p = a.parts.find(x => x.name === name);
    if (p) return p.args;
    if (a.parts.length === 1 && !name) return a.parts[0].args;
    return null;
  }
  anyArgs(id, ...names) { for (const n of names) { const a = this.args(id, n); if (a) return a; } return null; }

  byType() {
    if (this._byType) return this._byType;
    const m = new Map();
    for (const id of this.order) if (this.entities.has(id)) for (const n of this.names(id)) { let a = m.get(n); if (!a) m.set(n, a = []); a.push(id); }
    return this._byType = m;
  }
  ofType(...ns) { const bt = this.byType(); const r = []; for (const n of ns) { const a = bt.get(n); if (a) r.push(...a); } return r.sort((a, b) => a - b); }

  static refsIn(rhs) {
    const out = []; let inStr = false;
    for (let i = 0; i < rhs.length; i++) {
      const c = rhs.charCodeAt(i);
      if (inStr) { if (c === 39) { if (rhs.charCodeAt(i + 1) === 39) i++; else inStr = false; } continue; }
      if (c === 39) { inStr = true; continue; }
      if (c === 35) { let j = i + 1; while (j < rhs.length && rhs.charCodeAt(j) >= 48 && rhs.charCodeAt(j) <= 57) j++; if (j > i + 1) out.push(+rhs.slice(i + 1, j)); i = j - 1; }
    }
    return out;
  }
  refs(id) { const e = this.entities.get(id); return e ? StepModel.refsIn(e.rhs) : []; }
  referencedBy(id) {
    if (!this._rev) {
      const rev = new Map();
      for (const eid of this.order) { const e = this.entities.get(eid); if (!e) continue; for (const r of new Set(StepModel.refsIn(e.rhs))) { let a = rev.get(r); if (!a) rev.set(r, a = []); a.push(eid); } }
      this._rev = rev;
    }
    return this._rev.get(id) || [];
  }
  touch() { this._byType = null; this._rev = null; }

  nextId() { let m = 0; for (const id of this.order) if (id > m) m = id; return m + 1; }
  setRhs(id, rhs) { // throws on syntax error
    parseBody(rhs);
    const e = this.entities.get(id); if (!e) throw new Error('No entity #' + id);
    e.rhs = rhs.trim(); e.names = null; e.ast = null; this.touch();
  }
  setAst(id, ast) { const e = this.entities.get(id); e.rhs = serBody(ast); e.names = null; e.ast = ast; this.touch(); }
  add(rhsOrAst) {
    const id = this._next || (this._next = this.nextId());
    this._next = id + 1;
    const rhs = typeof rhsOrAst === 'string' ? rhsOrAst.trim() : serBody(rhsOrAst);
    if (typeof rhsOrAst === 'string') parseBody(rhs);
    this.entities.set(id, { id, rhs, names: null, ast: null }); this.order.push(id); this.touch(); return id;
  }
  remove(id) { this.entities.delete(id); const i = this.order.indexOf(id); if (i >= 0) this.order.splice(i, 1); this._next = 0; this.touch(); }

  validate() {
    const problems = []; let parsed = 0;
    for (const id of this.order) {
      const e = this.entities.get(id); if (!e) continue;
      try { this.ast(id); parsed++; } catch (err) { problems.push({ id, level: 'error', msg: 'Syntax: ' + err.message }); continue; }
      for (const r of new Set(StepModel.refsIn(e.rhs))) if (!this.entities.has(r)) problems.push({ id, level: 'error', msg: 'Reference to missing #' + r });
    }
    for (const m of this.errors) problems.push({ id: 0, level: 'warn', msg: m });
    return { problems, parsed, total: this.order.length };
  }

  serialize() {
    const out = ['ISO-10303-21;', 'HEADER;'];
    for (const h of this.header) out.push(h + ';');
    out.push('ENDSEC;', 'DATA;');
    for (const id of this.order) { const e = this.entities.get(id); if (e) out.push('#' + id + '=' + e.rhs + ';'); }
    out.push('ENDSEC;', 'END-ISO-10303-21;', '');
    return out.join('\n');
  }

  headerText() { return this.header.map(h => h + ';').join('\n'); }
  setHeaderText(t) { this.header = splitStatements(t).filter(Boolean); }

  /** Header helpers */
  headerEntry(name) {
    for (let i = 0; i < this.header.length; i++) {
      if (new RegExp('^' + name + '\\s*\\(', 'i').test(this.header[i])) return i;
    } return -1;
  }
  fileSchema() { const i = this.headerEntry('FILE_SCHEMA'); if (i < 0) return ''; const m = /'((?:[^']|'')*)'/.exec(this.header[i]); return m ? m[1] : ''; }
  recPracticeIds() {
    const i = this.headerEntry('FILE_DESCRIPTION'); if (i < 0) return [];
    const out = []; const re = /'((?:[^']|'')*CAx-IF Rec\.Pracs\.---(?:[^']|'')*)'/g; let m;
    while ((m = re.exec(this.header[i]))) out.push(m[1]);
    return out;
  }
  addRecPracticeId(id) {
    const i = this.headerEntry('FILE_DESCRIPTION');
    if (i < 0) { this.header.unshift("FILE_DESCRIPTION(('" + id + "'),'2;1')"); return; }
    if (this.header[i].includes(id)) return;
    // insert into the first (list) argument, right after its opening '(('
    this.header[i] = this.header[i].replace(/^(FILE_DESCRIPTION\s*\(\s*\()([\s\S]*?)(\)\s*,)/i, (m, a, list, c) => a + (list.trim() ? list + ',' : '') + "'" + id + "'" + c);
  }
}

/* ------------------------------------------------------------------ */
/* Units and measures                                                  */
/* ------------------------------------------------------------------ */

function unitInfo(m, uid) {
  const e = m.ent(uid); if (!e) return { label: '?', toDeg: 1, toMm: 1 };
  const t = e.rhs.toUpperCase();
  if (/CONVERSION_BASED_UNIT/.test(t)) {
    if (/'DEGREES?'/.test(t)) return { label: 'deg', toDeg: 1 };
    if (/'(INCH|IN)'/.test(t)) return { label: 'in', toMm: 25.4 };
    if (/'(FOOT|FT)'/.test(t)) return { label: 'ft', toMm: 304.8 };
    if (/'(THOU|MIL)'/.test(t)) return { label: 'mil', toMm: 0.0254 };
    return { label: 'conv', toDeg: 1 };
  }
  if (/\.RADIAN\./.test(t)) return { label: 'rad', toDeg: 180 / Math.PI };
  if (/\.MILLI\.\s*,\s*\.METRE\./.test(t)) return { label: 'mm', toMm: 1 };
  if (/\.CENTI\.\s*,\s*\.METRE\./.test(t)) return { label: 'cm', toMm: 10 };
  if (/\.MICRO\.\s*,\s*\.METRE\./.test(t)) return { label: 'µm', toMm: 0.001 };
  if (/\.METRE\./.test(t)) return { label: 'm', toMm: 1000 };
  return { label: '?', toDeg: 1, toMm: 1 };
}

/** Read a measure_representation_item -> {type, value, unit(label), unitInfo} */
function readMeasure(m, id) {
  let a; try { a = m.ast(id); } catch (e) { return null; }
  if (!a) return null;
  let val = null, unit = null;
  for (const p of a.parts) {
    if (/MEASURE_WITH_UNIT$/.test(p.name) && p.args.length >= 2) { val = p.args[0]; unit = p.args[1]; }
    else if (p.name === 'MEASURE_REPRESENTATION_ITEM' && p.args.length === 3) { val = p.args[1]; unit = p.args[2]; }
  }
  if (!val || val.k !== 'typed') return null;
  const num = val.args[0] && val.args[0].k === 'num' ? parseFloat(val.args[0].v) : NaN;
  const u = unit && unit.k === 'ref' ? unitInfo(m, unit.v) : { label: '' };
  return { type: val.name, value: num, unit: u.label, info: u, name: (a.parts.find(p => p.name === 'REPRESENTATION_ITEM') || { args: [] }).args[0] };
}

/* ------------------------------------------------------------------ */
/* Composites reader                                                   */
/* ------------------------------------------------------------------ */

const TABLE_KINDS = [
  ['ply_laminate_table', /^PLY_LAMINATE_(TABLE|DEFINITION)$/],
  ['composite_assembly_table', /^COMPOSITE_ASSEMBLY_(TABLE|DEFINITION)$/],
  ['thickness_laminate_table', /^THICKNESS_LAMINATE_(TABLE|DEFINITION)$/],
  ['percentage_laminate_table', /^PERCENTAGE_LAMIN(A)?TE_(TABLE|DEFINITION)$/],
  ['smeared_material', /^SMEARED_(MATERIAL|LAMINATE)_DEFINITION$/]
];
const SEQ_RE = /^(PLY_LAMINATE|COMPOSITE_ASSEMBLY)_SEQUENCE_DEFINITION$/;
const CONSTITUENT_CATS = new Set(['ply', 'processed_core', 'filament_laminate', 'ply_laminate', 'composite_assembly']);
const STOCK_CATS = new Set(['isotropic_material', 'anisotropic_material', 'filament_assembly', 'discontinuous_fiber_assembly', 'braided_assembly', 'woven_assembly', 'stock_core']);
const ROSETTE_RE = /^(CARTESIAN_11|CURVE_11|CYLINDRICAL_11|POLAR_11)$/;

function fmtAngle(a) { const r = Math.round(a * 1e4) / 1e4; return String(Object.is(r, -0) || r === 0 ? 0 : r); }

/** Laminate shorthand, e.g. [0,90,45]2s ; non-symmetric: [0,90]3 ; odd symmetric: [0,90,45̄]s (overbar = centre ply). */
function laminateShorthand(angles) {
  const n = angles.length; if (!n) return '';
  const s = angles.map(fmtAngle);
  const period = arr => { for (let p = 1; p <= arr.length; p++) { if (arr.length % p) continue; let ok = true; for (let i = p; i < arr.length; i++) if (arr[i] !== arr[i - p]) { ok = false; break; } if (ok) return p; } return arr.length; };
  const pal = n > 1 && s.every((v, i) => v === s[n - 1 - i]);
  if (pal) {
    const half = Math.ceil(n / 2); const h = s.slice(0, half);
    if (n % 2 === 0) { const p = period(h), k = half / p; return '[' + h.slice(0, p).join(',') + ']' + (k > 1 ? k : '') + 's'; }
    const core = h.slice(0, half - 1), c = h[half - 1] + '\u0304';
    return '[' + core.concat([c]).join(',') + ']s';
  }
  const p = period(s), k = n / p;
  return '[' + s.slice(0, p).join(',') + ']' + (k > 1 ? k : '');
}

function analyzeComposites(m) {
  const res = { tables: [], counts: {}, llai: 0, schema: m.fileSchema(), recPractices: m.recPracticeIds(), hasComposites: false };
  const bt = m.byType();
  const count = (re) => { let c = 0; for (const [k, v] of bt) if (re.test(k)) c += v.length; return c; };
  res.counts = {
    'Ply laminate tables': count(/^PLY_LAMINATE_(TABLE|DEFINITION)$/),
    'Composite assembly tables': count(/^COMPOSITE_ASSEMBLY_(TABLE|DEFINITION)$/),
    'Thickness laminate tables': count(/^THICKNESS_LAMINATE_(TABLE|DEFINITION)$/),
    'Percentage laminate tables': count(/^PERCENTAGE_LAMIN(A)?TE_(TABLE|DEFINITION)$/),
    'Smeared material': count(/^SMEARED_(MATERIAL|LAMINATE)_DEFINITION$/),
    'Ply / composite sequences': count(SEQ_RE),
    'Rosettes (cartesian/curve/cylindrical/polar 11)': count(ROSETTE_RE),
    'Ply orientation angles': count(/^(PLY|LAID)_ORIENTATION_ANGLE$/),
    'Point zone shapes (core samples)': count(/^POINT_ZONE_SHAPE$/),
    'Edge zone shapes': count(/^EDGE_ZONE_SHAPE$/),
    'Courses / sectors / ply pieces': count(/^(COURSE|SECTOR|PLY_PIECE)$/),
    'LLAI (limited length/area indicators)': count(/(^|_)LLAI$|^(POINT|LINE|AREA)_BASED_LLAI$|^(BUTT|OVERLAP)_SPLICE_AREA$|^USER_DEFINED_LLAI$/)
  };
  res.llai = res.counts['LLAI (limited length/area indicators)'];
  res.hasCompositeRP = res.recPractices.some(s => /Composite Materials/i.test(s));
  res.notes = [];
  res.rosettes = readRosettes(m);
  res.hasComposites = Object.values(res.counts).some(v => v > 0);
  if (!res.hasComposites) return res;

  // --- products, formations, definitions
  const pdInfo = new Map();      // pdId -> {id, args, product, productName}
  const prodName = new Map();
  for (const id of m.ofType('PRODUCT')) { const a = m.args(id, 'PRODUCT'); if (a && a[1]) prodName.set(id, decodeStr(a[1].v || '')); }
  const pdfProd = new Map();
  for (const id of m.ofType('PRODUCT_DEFINITION_FORMATION', 'PRODUCT_DEFINITION_FORMATION_WITH_SPECIFIED_SOURCE')) {
    const a = m.anyArgs(id, 'PRODUCT_DEFINITION_FORMATION', 'PRODUCT_DEFINITION_FORMATION_WITH_SPECIFIED_SOURCE'); if (a && a[2] && a[2].k === 'ref') pdfProd.set(id, a[2].v);
  }
  // product_definition and its composite subtypes (tables / sequences), which 3DEXPERIENCE writes as simple instances with the inherited attributes
  const pdArgs = id => { const q = m.ast(id); const p = q.parts.find(x => x.name === 'PRODUCT_DEFINITION') || (q.parts.length === 1 ? q.parts[0] : null); return p ? p.args : null; };
  const pdTypeNames = []; for (const [k] of bt) if (k === 'PRODUCT_DEFINITION' || SEQ_RE.test(k) || TABLE_KINDS.some(([, re]) => re.test(k)) || /^(PLY|PERCENTAGE_PLY|COMPOSITE|FILAMENT)[A-Z_]*_DEFINITION$/.test(k)) pdTypeNames.push(k);
  for (const id of m.ofType(...pdTypeNames)) {
    const a = pdArgs(id); if (!a) continue;
    const prod = a[2] && a[2].k === 'ref' ? pdfProd.get(a[2].v) : undefined;
    pdInfo.set(id, { id, pdId: a[0] ? decodeStr(a[0].v || '') : '', desc: a[1] ? decodeStr(a[1].v || '') : '', product: prod, name: prodName.get(prod) || '' });
  }
  const cats = new Map();        // product -> Set(category names normalised)
  for (const id of m.ofType('PRODUCT_RELATED_PRODUCT_CATEGORY')) {
    const a = m.args(id, 'PRODUCT_RELATED_PRODUCT_CATEGORY'); if (!a || !a[0]) continue;
    const nm = decodeStr(a[0].v || '').toLowerCase().replace(/[\s-]+/g, '_');
    const list = a[2] && a[2].k === 'list' ? a[2].v : [];
    for (const r of list) if (r.k === 'ref') { let s = cats.get(r.v); if (!s) cats.set(r.v, s = new Set()); s.add(nm); }
  }
  const pdCats = pd => { const i = pdInfo.get(pd); return (i && cats.get(i.product)) || new Set(); };
  const tableKind = pd => { for (const n of m.names(pd)) for (const [k, re] of TABLE_KINDS) if (re.test(n)) return k; return null; };
  const isSeq = pd => m.names(pd).some(n => SEQ_RE.test(n));
  const isConstituent = pd => { if (m.names(pd).some(n => /^PERCENTAGE_PLY(_DEFINITION)?$|^PLY_DEFINITION$/.test(n))) return true; for (const c of pdCats(pd)) if (CONSTITUENT_CATS.has(c)) return true; return false; };
  const constKind = pd => { const n = m.names(pd).find(x => /^PERCENTAGE_PLY(_DEFINITION)?$/.test(x)); if (n) return 'percentage_ply'; for (const c of pdCats(pd)) if (CONSTITUENT_CATS.has(c)) return c; return 'ply'; };

  // --- relationships
  const relArgs = (id, own) => m.args(id, 'PRODUCT_DEFINITION_RELATIONSHIP') || m.args(id, own);
  const kids = new Map();
  for (const id of m.ofType('NEXT_ASSEMBLY_USAGE_OCCURRENCE')) {
    const a = relArgs(id, 'NEXT_ASSEMBLY_USAGE_OCCURRENCE'); if (!a || !a[3] || !a[4] || a[3].k !== 'ref' || a[4].k !== 'ref') continue;
    let l = kids.get(a[3].v); if (!l) kids.set(a[3].v, l = []); l.push(a[4].v);
  }
  const material = new Map();    // pd -> related pd (make_from_usage_option)
  for (const id of m.ofType('MAKE_FROM_USAGE_OPTION')) {
    const a = relArgs(id, 'MAKE_FROM_USAGE_OPTION'); if (a && a[3] && a[4] && a[3].k === 'ref' && a[4].k === 'ref') { let l = material.get(a[3].v); if (!l) material.set(a[3].v, l = []); l.push(a[4].v); }
  }
  // property_definition -> representations
  const pdProps = new Map();     // definition id -> [property_definition ids]
  for (const id of m.ofType('PROPERTY_DEFINITION', 'MATERIAL_PROPERTY')) {
    const a = m.anyArgs(id, 'PROPERTY_DEFINITION'); if (a && a[2] && a[2].k === 'ref') { let l = pdProps.get(a[2].v); if (!l) pdProps.set(a[2].v, l = []); l.push(id); }
  }
  const propReps = new Map();    // property_definition id -> [rep ids]
  for (const id of m.ofType('PROPERTY_DEFINITION_REPRESENTATION')) {
    const a = m.args(id, 'PROPERTY_DEFINITION_REPRESENTATION'); if (a && a[0] && a[1] && a[0].k === 'ref' && a[1].k === 'ref') { let l = propReps.get(a[0].v); if (!l) propReps.set(a[0].v, l = []); l.push(a[1].v); }
  }
  const repsOf = defId => { const out = []; for (const p of pdProps.get(defId) || []) for (const r of propReps.get(p) || []) out.push({ prop: p, rep: r }); return out; };
  const repItems = rep => { let a = m.args(rep, 'REPRESENTATION'); if (!a) { const q = m.ast(rep); if (q.parts.length === 1) a = q.parts[0].args; } return a && a[1] && a[1].k === 'list' ? a[1].v.filter(x => x.k === 'ref').map(x => x.v) : []; };
  const propName = p => { const a = m.anyArgs(p, 'PROPERTY_DEFINITION'); return a && a[0] ? decodeStr(a[0].v || '') : ''; };
  // rosette relation: ply_orientation_angle (rep_1 = reinforcement_orientation_basis, rep_2 = ply angle rep)
  const rosetteOf = new Map();
  for (const id of m.ofType('PLY_ORIENTATION_ANGLE', 'LAID_ORIENTATION_ANGLE')) {
    const q = m.ast(id); const a = m.args(id, 'REPRESENTATION_RELATIONSHIP') || (q.parts.length === 1 ? q.parts[0].args : null); if (a && a[2] && a[3] && a[2].k === 'ref' && a[3].k === 'ref') rosetteOf.set(a[3].v, a[2].v);
  }
  const rosetteInfo = rep => {
    if (!m.has(rep)) return null;
    const names = m.names(rep); const ty = names.find(n => ROSETTE_RE.test(n)) || names.find(n => /REINFORCEMENT_ORIENTATION_BASIS/.test(n)) || '';
    let a = m.args(rep, 'REPRESENTATION'); if (!a) { const q = m.ast(rep); if (q.parts.length === 1) a = q.parts[0].args; }
    return { id: rep, name: a && a[0] && a[0].k === 'str' ? decodeStr(a[0].v || '') : '', type: ty.toLowerCase() };
  };
  // core samples: POINT_ZONE_SHAPE reachable from the table via product_definition_shape / shape_aspect
  const zoneKind = tablePd => {
    const found = new Set();
    const pdsList = m.referencedBy(tablePd).filter(r => m.isA(r, 'PRODUCT_DEFINITION_SHAPE'));
    const defs = new Set(pdsList);
    for (const pds of pdsList) for (const sa of m.referencedBy(pds)) if (m.isA(sa, 'SHAPE_ASPECT')) { defs.add(sa); for (const pr of m.referencedBy(sa)) if (m.isA(pr, 'PROPERTY_DEFINITION')) defs.add(pr); }
    for (const d of defs) for (const sdr of m.referencedBy(d)) if (m.isA(sdr, 'SHAPE_DEFINITION_REPRESENTATION')) {
      const a = m.args(sdr, 'SHAPE_DEFINITION_REPRESENTATION'); if (a && a[1] && a[1].k === 'ref') for (const n of m.names(a[1].v)) if (/^(POINT|EDGE)_ZONE_SHAPE$/.test(n)) found.add(n);
    }
    return found;
  };

  const pdProduct = pd => (pdInfo.get(pd) || {}).name || '';
  const pdLabel = pd => { const i = pdInfo.get(pd); if (!i) return '#' + pd; return isSeq(pd) ? (i.pdId || i.name) : (i.name || i.pdId); };

  const plyData = pd => {
    const out = { pd, name: pdLabel(pd), kind: constKind(pd), angle: null, angleRaw: '', thickness: null, thicknessUnit: '', percent: null, material: '', rosette: null };
    for (const { rep, prop } of repsOf(pd)) {
      for (const it of repItems(rep)) {
        const me = readMeasure(m, it); if (!me) continue;
        if (me.type === 'PLANE_ANGLE_MEASURE') { out.angle = me.value * (me.info.toDeg || 1); out.angleRaw = me.value + ' ' + me.unit; const rb = rosetteOf.get(rep); if (rb) out.rosette = rosetteInfo(rb); }
        else if (me.type === 'LENGTH_MEASURE' && out.thickness == null) { out.thickness = me.value; out.thicknessUnit = me.unit; }
        else if (me.type === 'RATIO_MEASURE') out.percent = me.value;
      }
    }
    const mat = (material.get(pd) || []).find(x => pdInfo.has(x)); if (mat) out.material = pdProduct(mat) || pdLabel(mat);
    out.shapes = []; out.curves = [];      // curves: boundary curves of the ply (outer bound / inner bounds) as {id, role}
    for (const pds of m.referencedBy(pd)) if (m.isA(pds, 'PRODUCT_DEFINITION_SHAPE')) for (const sa of m.referencedBy(pds)) if (m.isA(sa, 'SHAPE_ASPECT')) {
      const a = m.args(sa, 'SHAPE_ASPECT'); const role = a && a[0] && a[0].v ? decodeStr(a[0].v) : ''; if (role) out.shapes.push(role);
      for (const pr of m.referencedBy(sa)) if (m.isA(pr, 'PROPERTY_DEFINITION')) for (const sdr of m.referencedBy(pr)) if (m.isA(sdr, 'SHAPE_DEFINITION_REPRESENTATION')) {
        const sa2 = m.args(sdr, 'SHAPE_DEFINITION_REPRESENTATION'); if (!sa2 || !sa2[1] || sa2[1].k !== 'ref') continue;
        const rep = sa2[1].v; let ra = m.args(rep, 'REPRESENTATION'); if (!ra) { const q = m.ast(rep); if (q.parts.length === 1) ra = q.parts[0].args; }
        if (ra && ra[1] && ra[1].k === 'list') for (const it of ra[1].v) if (it.k === 'ref' && m.names(it.v).some(n => /(^|_)CURVE$|^POLYLINE$/.test(n)) && !out.curves.some(c => c.id === it.v)) out.curves.push({ id: it.v, role });
      }
    }
    return out;
  };

  for (const [pd] of pdInfo) {
    const kind = tableKind(pd); if (!kind) continue;
    const info = pdInfo.get(pd);
    const T = { pd, kind, name: info.pdId || info.name, productName: info.name, plies: [], sequences: [], rosettes: [], zones: [...zoneKind(pd)] };
    T.isCoreSample = T.zones.includes('POINT_ZONE_SHAPE');
    // rosettes (property_definition 'basis' on the table)
    for (const { prop, rep } of repsOf(pd)) { if (/basis/i.test(propName(prop)) || m.names(rep).some(n => /REINFORCEMENT_ORIENTATION_BASIS/.test(n))) { const r = rosetteInfo(rep); if (r) T.rosettes.push(r); } }
    // table-level thickness for zone tables
    for (const { rep } of repsOf(pd)) for (const it of repItems(rep)) { const me = readMeasure(m, it); if (me && me.type === 'LENGTH_MEASURE') { T.totalThickness = me.value; T.totalThicknessUnit = me.unit; } }
    // stacking order
    const seen = new Set([pd]);
    const visit = (node, seq) => {
      const ch = (kids.get(node) || []).filter(c => !seen.has(c));
      const sq = ch.filter(isSeq), other = ch.filter(c => !isSeq(c));
      for (const o of other) {
        if (seen.has(o)) continue; seen.add(o);
        if (isConstituent(o)) { const p = plyData(o); p.seq = seq; p.index = T.plies.length + 1; T.plies.push(p); }
        visit(o, seq);
      }
      for (const s of sq) { if (seen.has(s)) continue; seen.add(s); T.sequences.push(pdLabel(s)); visit(s, pdLabel(s)); }
    };
    visit(pd, '');
    T.orientations = T.plies.filter(p => p.angle != null).map(p => p.angle);
    T.shorthand = T.orientations.length && T.kind !== 'percentage_laminate_table' ? laminateShorthand(T.orientations) : '';
    const units = new Set(T.plies.filter(p => p.thickness != null).map(p => p.thicknessUnit));
    if (T.plies.some(p => p.thickness != null)) {
      T.sumThickness = T.plies.reduce((s, p) => s + (p.thickness || 0), 0);
      T.sumThicknessUnit = units.size === 1 ? [...units][0] : 'mixed units';
    }
    if (T.kind === 'percentage_laminate_table') { T.percentTotal = T.plies.reduce((s, p) => s + (p.percent || 0), 0); }
    res.tables.push(T);
  }
  for (const r of res.rosettes) r.tables = res.tables.filter(t => t.rosettes.some(x => x.id === r.id)).map(t => t.name);
  if (!res.tables.length) {
    res.notes.push('No laminate tables, plies, sequences or core samples are present in this file.');
    for (const pc of m.ofType('PRODUCT_DEFINITION_CONTEXT')) { const a = m.args(pc, 'PRODUCT_DEFINITION_CONTEXT'); if (a && a[0] && /composite/i.test(a[0].v || '') && !m.referencedBy(pc).length) res.notes.push("A product_definition_context named '" + decodeStr(a[0].v) + "' is declared but no product_definition uses it, so no composite structure was exported.");
    }
  }
  if (res.rosettes.some(r => !r.tables.length) && res.tables.length === 0) res.notes.push('Rosettes are present but not linked to any laminate table.');
  return res;
}

/* ------------------------------------------------------------------ */
/* Assembly structure + instance transforms                            */
/* ------------------------------------------------------------------ */

const v3 = a => a.map(Number);
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const norm = a => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };

function readTriple(m, id, name) {
  const a = m.args(id, name); if (!a) return null;
  const l = a[1];
  if (!l || l.k !== 'list') return null;
  return v3(l.v.map(x => parseFloat(x.v)));
}
function readPlacement(m, id) {
  let ast; try { ast = m.ast(id); } catch (e) { return null; }
  const p3 = ast.parts.find(p => p.name === 'AXIS2_PLACEMENT_3D'); if (!p3) return null;
  let locRef, axRef, rfRef;
  const pl = ast.parts.find(p => p.name === 'PLACEMENT');
  if (pl && p3.args.length <= 2) { locRef = pl.args[0]; axRef = p3.args[0]; rfRef = p3.args[1]; }       // split complex form (3DEXPERIENCE rosettes)
  else { locRef = p3.args[1]; axRef = p3.args[2]; rfRef = p3.args[3]; }
  const loc = locRef && locRef.k === 'ref' ? readTriple(m, locRef.v, 'CARTESIAN_POINT') : [0, 0, 0];
  const z = axRef && axRef.k === 'ref' ? norm(readTriple(m, axRef.v, 'DIRECTION') || [0, 0, 1]) : [0, 0, 1];
  let x = rfRef && rfRef.k === 'ref' ? readTriple(m, rfRef.v, 'DIRECTION') : null;
  if (!x) x = Math.abs(z[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
  const d = dot(x, z); x = norm([x[0] - d * z[0], x[1] - d * z[1], x[2] - d * z[2]]);
  return { loc: loc || [0, 0, 0], x, z, y: cross(z, x) };
}
function toEuler(p) {   // R = Rz*Ry*Rx, columns X,Y,Z
  const R20 = p.x[2];
  const ry = -Math.asin(Math.max(-1, Math.min(1, R20)));
  let rx, rz;
  if (Math.abs(R20) < 0.999999) { rx = Math.atan2(p.y[2], p.z[2]); rz = Math.atan2(p.x[1], p.x[0]); }
  else { rz = 0; rx = Math.atan2(-p.z[1], p.y[1]); }
  const d = 180 / Math.PI; const r = v => Math.round(v * d * 1e6) / 1e6 || 0;
  return { rx: r(rx), ry: r(ry), rz: r(rz) };
}
function fromEuler(rx, ry, rz) {
  const g = Math.PI / 180; const cx = Math.cos(rx * g), sx = Math.sin(rx * g), cy = Math.cos(ry * g), sy = Math.sin(ry * g), cz = Math.cos(rz * g), sz = Math.sin(rz * g);
  const R = [[cz * cy, cz * sy * sx - sz * cx, cz * sy * cx + sz * sx], [sz * cy, sz * sy * sx + cz * cx, sz * sy * cx - cz * sx], [-sy, cy * sx, cy * cx]];
  const cl = n => [R[0][n], R[1][n], R[2][n]].map(v => Math.abs(v) < 1e-12 ? 0 : v);
  return { x: cl(0), y: cl(1), z: cl(2) };
}

function buildAssembly(m) {
  const info = analyzeCompositeIndex(m);
  const pd = new Map();
  const prodName = new Map(); for (const id of m.ofType('PRODUCT')) { const a = m.args(id, 'PRODUCT'); if (a && a[1]) prodName.set(id, decodeStr(a[1].v || '')); }
  const pdfProd = new Map(); for (const id of m.ofType('PRODUCT_DEFINITION_FORMATION', 'PRODUCT_DEFINITION_FORMATION_WITH_SPECIFIED_SOURCE')) { const a = m.anyArgs(id, 'PRODUCT_DEFINITION_FORMATION', 'PRODUCT_DEFINITION_FORMATION_WITH_SPECIFIED_SOURCE'); if (a && a[2] && a[2].k === 'ref') pdfProd.set(id, a[2].v); }
  const prodDesc = new Map(); const prodId = new Map();
  for (const id of m.ofType('PRODUCT')) { const a = m.args(id, 'PRODUCT'); if (a) { prodId.set(id, decodeStr(a[0].v || '')); prodDesc.set(id, a[2] ? decodeStr(a[2].v || '') : ''); } }
  for (const id of m.ofType('PRODUCT_DEFINITION')) {
    const a = m.args(id, 'PRODUCT_DEFINITION'); if (!a) continue; const prod = a[2] && a[2].k === 'ref' ? pdfProd.get(a[2].v) : undefined;
    pd.set(id, { id, product: prod, name: prodName.get(prod) || '', productId: prodId.get(prod) || '', desc: prodDesc.get(prod) || '' });
  }
  const nauos = [];
  for (const id of m.ofType('NEXT_ASSEMBLY_USAGE_OCCURRENCE')) {
    const a = m.args(id, 'PRODUCT_DEFINITION_RELATIONSHIP') || m.args(id, 'NEXT_ASSEMBLY_USAGE_OCCURRENCE'); if (!a || !a[3] || !a[4]) continue;
    nauos.push({ id, name: decodeStr(a[1].v || ''), parent: a[3].v, child: a[4].v });
  }
  // placement chain: NAUO <- PDS <- CDSR -> RRWT -> IDT
  const pdsOfNauo = new Map();
  for (const id of m.ofType('PRODUCT_DEFINITION_SHAPE')) { const a = m.args(id, 'PRODUCT_DEFINITION_SHAPE'); if (a && a[2] && a[2].k === 'ref') pdsOfNauo.set(a[2].v, id); }
  const cdsrOfPds = new Map();
  for (const id of m.ofType('CONTEXT_DEPENDENT_SHAPE_REPRESENTATION')) { const a = m.args(id, 'CONTEXT_DEPENDENT_SHAPE_REPRESENTATION'); if (a && a[1] && a[1].k === 'ref' && a[0].k === 'ref') cdsrOfPds.set(a[1].v, { id, rrwt: a[0].v }); }
  const nauoView = n => {
    const pds = pdsOfNauo.get(n.id); const c = pds && cdsrOfPds.get(pds);
    const out = { nauo: n.id, name: n.name, parent: n.parent, child: n.child, rrwt: c ? c.rrwt : 0 };
    if (c) {
      const t = m.args(c.rrwt, 'REPRESENTATION_RELATIONSHIP_WITH_TRANSFORMATION');
      if (t && t[0] && t[0].k === 'ref') {
        out.idt = t[0].v; const ia = m.args(out.idt, 'ITEM_DEFINED_TRANSFORMATION');
        if (ia && ia[2].k === 'ref' && ia[3].k === 'ref') { out.item1 = ia[2].v; out.item2 = ia[3].v; try { const pl = readPlacement(m, ia[3].v); if (pl) { out.placement = pl; out.euler = toEuler(pl); } } catch (e) { /* ignore */ } }
      } else if (t) out.inlineTransform = true;
    }
    return out;
  };
  const byParent = new Map(); const children = new Set();
  for (const n of nauos) {
    if (info.structural.has(n.parent) || info.structural.has(n.child)) continue;   // composite stacking relations
    let l = byParent.get(n.parent); if (!l) byParent.set(n.parent, l = []); l.push(nauoView(n)); children.add(n.child);
  }
  const roots = [];
  for (const [id, p] of pd) if (!info.structural.has(id) && !children.has(id) && (byParent.has(id))) roots.push(id);
  if (!roots.length) for (const [id, p] of pd) if (!info.structural.has(id) && !children.has(id) && info.design.has(id)) roots.push(id);
  const build = (pdId, via, depth, trail) => {
    const p = pd.get(pdId) || { name: '#' + pdId, productId: '', desc: '' };
    const node = { pd: pdId, product: p.product, name: p.name || p.productId || '#' + pdId, productId: p.productId, desc: p.desc, via: via || null, children: [] };
    if (depth > 40 || trail.has(pdId)) return node;
    const t2 = new Set(trail); t2.add(pdId);
    for (const v of byParent.get(pdId) || []) node.children.push(build(v.child, v, depth + 1, t2));
    return node;
  };
  return { roots: roots.map(r => build(r, null, 0, new Set())), pdCount: pd.size, nauoCount: nauos.length };
}

// Which product_definitions are composite-structural (tables, sequences, constituents, stock materials)?
function analyzeCompositeIndex(m) {
  const structural = new Set(); const design = new Set();
  const pdf = new Map(); for (const id of m.ofType('PRODUCT_DEFINITION_FORMATION', 'PRODUCT_DEFINITION_FORMATION_WITH_SPECIFIED_SOURCE')) { const a = m.anyArgs(id, 'PRODUCT_DEFINITION_FORMATION', 'PRODUCT_DEFINITION_FORMATION_WITH_SPECIFIED_SOURCE'); if (a && a[2] && a[2].k === 'ref') pdf.set(id, a[2].v); }
  const prodCat = new Map();
  for (const id of m.ofType('PRODUCT_RELATED_PRODUCT_CATEGORY')) {
    const a = m.args(id, 'PRODUCT_RELATED_PRODUCT_CATEGORY'); if (!a || !a[0]) continue;
    const nm = decodeStr(a[0].v || '').toLowerCase().replace(/[\s-]+/g, '_');
    for (const r of (a[2] && a[2].k === 'list' ? a[2].v : [])) if (r.k === 'ref') { let s = prodCat.get(r.v); if (!s) prodCat.set(r.v, s = new Set()); s.add(nm); }
  }
  for (const id of m.ofType('PRODUCT_DEFINITION')) {
    const names = m.names(id);
    const a = m.args(id, 'PRODUCT_DEFINITION'); const prod = a && a[2] && a[2].k === 'ref' ? pdf.get(a[2].v) : undefined; const cs = prodCat.get(prod) || new Set();
    let s = names.some(n => TABLE_KINDS.some(([, re]) => re.test(n)) || SEQ_RE.test(n) || /^PERCENTAGE_PLY(_DEFINITION)?$/.test(n));
    for (const c of cs) if (CONSTITUENT_CATS.has(c) || STOCK_CATS.has(c)) s = true;
    if (s) structural.add(id); else design.add(id);
  }
  return { structural, design };
}

/** Replace the placement of an instance (NAUO) with loc + euler (deg). Creates fresh entities, so shared geometry is untouched. */
function setInstanceTransform(m, nauoId, t) {
  const asm = buildAssembly(m); let v = null;
  (function walk(n) { if (n.via && n.via.nauo === nauoId) v = n.via; n.children.forEach(walk); })({ children: asm.roots });
  if (!v || !v.rrwt) throw new Error('This instance has no context-dependent shape representation (no placement to edit).');
  if (!v.idt) throw new Error('Transformation is inline or unsupported; edit entity #' + v.rrwt + ' in the Entities tab.');
  const o = fromEuler(t.rx, t.ry, t.rz);
  const pt = m.add({ parts: [{ name: 'CARTESIAN_POINT', args: [S(''), { k: 'list', v: [N(t.x), N(t.y), N(t.z)] }] }] });
  const dz = m.add({ parts: [{ name: 'DIRECTION', args: [S(''), { k: 'list', v: o.z.map(N) }] }] });
  const dx = m.add({ parts: [{ name: 'DIRECTION', args: [S(''), { k: 'list', v: o.x.map(N) }] }] });
  const ap = m.add({ parts: [{ name: 'AXIS2_PLACEMENT_3D', args: [S(''), R(pt), R(dz), R(dx)] }] });
  const idtA = m.ast(v.idt).parts[0].args.map(x => JSON.parse(JSON.stringify(x)));
  idtA[3] = R(ap);
  const idt2 = m.add({ parts: [{ name: 'ITEM_DEFINED_TRANSFORMATION', args: idtA }] });
  const ast = JSON.parse(JSON.stringify(m.ast(v.rrwt)));
  ast.parts.find(p => p.name === 'REPRESENTATION_RELATIONSHIP_WITH_TRANSFORMATION').args[0] = R(idt2);
  m.setAst(v.rrwt, ast);
  return { placement: ap, idt: idt2 };
}

/** Edit PRODUCT fields (id, name, description) */
function setProductFields(m, productId, f) {
  const ast = JSON.parse(JSON.stringify(m.ast(productId))); const a = ast.parts.find(p => p.name === 'PRODUCT').args;
  if (f.id != null) a[0] = S(f.id); if (f.name != null) a[1] = S(f.name); if (f.desc != null) a[2] = S(f.desc);
  m.setAst(productId, ast);
}


/** All rosettes (reinforcement_orientation_basis and the *_11 subtypes) with their placement. */
function readRosettes(m) {
  const out = []; const seen = new Set();
  const make = (id, itemIds) => {
    const names = m.names(id); let ty = names.find(n => ROSETTE_RE.test(n)) || ''; let pl = null, itemId = 0;
    for (const it of itemIds) { const nn = m.names(it); const t2 = nn.find(n => ROSETTE_RE.test(n)); if (t2 && !ty) ty = t2; if (!pl) { try { pl = readPlacement(m, it); } catch (e) { /* not a placement */ } if (pl) itemId = it; } }
    if (!pl) { try { pl = readPlacement(m, id); } catch (e) { /* none */ } }
    let a = null; try { const q = m.ast(id); a = (m.args(id, 'REPRESENTATION') || (q.parts.length === 1 ? q.parts[0].args : null)); } catch (e) { /* ignore */ }
    const nm = a && a[0] && a[0].k === 'str' ? decodeStr(a[0].v || '') : '';
    let itemName = ''; if (itemId) { const ia = m.args(itemId, 'REPRESENTATION_ITEM'); if (ia && ia[0]) itemName = decodeStr(ia[0].v || ''); }
    out.push({ id, name: nm || itemName || '#' + id, itemName, type: (ty || 'reinforcement_orientation_basis').toLowerCase(), item: itemId, placement: pl, euler: pl ? toEuler(pl) : null, tables: [] });
  };
  for (const id of m.ofType('REINFORCEMENT_ORIENTATION_BASIS')) {
    seen.add(id); let items = []; try { const q = m.ast(id); const a = m.args(id, 'REPRESENTATION') || (q.parts.length === 1 ? q.parts[0].args : []); const l = a && a[1]; if (l && l.k === 'list') items = l.v.filter(x => x.k === 'ref').map(x => x.v); } catch (e) { /* ignore */ }
    make(id, items);
  }
  for (const id of m.ofType('CARTESIAN_11', 'CURVE_11', 'CYLINDRICAL_11', 'POLAR_11')) if (!seen.has(id) && !out.some(r => r.item === id)) make(id, []);
  return out;
}

/* ---- wireframe curves (composite_curve / trimmed_curve / b_spline_curve_with_knots / polyline) ---- */
const NAMED_COLOURS = { black: [0, 0, 0], white: [1, 1, 1], red: [0.9, 0.1, 0.1], green: [0.1, 0.65, 0.2], blue: [0.1, 0.3, 0.9], yellow: [0.85, 0.75, 0.05], cyan: [0.05, 0.7, 0.8], magenta: [0.8, 0.1, 0.8] };
const numOf = x => x && x.k === 'num' ? parseFloat(x.v) : NaN;
function readBSplineGeom(m, id) {
  let a; try { a = m.ast(id); } catch (e) { return null; }
  const kn = a.parts.find(p => p.name === 'B_SPLINE_CURVE_WITH_KNOTS'); if (!kn) return null;
  let deg, ptl, mults, knots, w = null;
  if (a.parts.length === 1) { const x = kn.args; deg = numOf(x[1]); ptl = x[2]; mults = x[6]; knots = x[7]; }
  else { const b = a.parts.find(p => p.name === 'B_SPLINE_CURVE'); if (!b) return null; deg = numOf(b.args[0]); ptl = b.args[1]; mults = kn.args[0]; knots = kn.args[1]; const r = a.parts.find(p => p.name === 'RATIONAL_B_SPLINE_CURVE'); if (r && r.args[0].k === 'list') w = r.args[0].v.map(numOf); }
  if (!ptl || ptl.k !== 'list' || !mults || !knots) return null;
  const P = ptl.v.map(r => readTriple(m, r.v, 'CARTESIAN_POINT')); if (P.some(p => !p)) return null;
  const U = []; mults.v.forEach((mu, i) => { for (let k = 0; k < numOf(mu); k++) U.push(numOf(knots.v[i])); });
  if (U.length !== P.length + deg + 1) return null;
  return { deg, P, U, w };
}
function sampleBSpline(g, perSpan) {
  const { deg, P, U, w } = g; const n = P.length; const pts = [], ts = [];
  const at = (t, k) => {
    const d = []; for (let j = 0; j <= deg; j++) { const p = P[j + k - deg], ww = w ? w[j + k - deg] : 1; d.push([p[0] * ww, p[1] * ww, p[2] * ww, ww]); }
    for (let r = 1; r <= deg; r++) for (let j = deg; j >= r; j--) {
      const den = U[j + 1 + k - r] - U[j + k - deg]; const al = den > 0 ? (t - U[j + k - deg]) / den : 0;
      for (let q = 0; q < 4; q++) d[j][q] = (1 - al) * d[j - 1][q] + al * d[j][q];
    }
    const r = d[deg]; return [r[0] / r[3], r[1] / r[3], r[2] / r[3]];
  };
  for (let k = deg; k < n; k++) {
    if (!(U[k + 1] > U[k])) continue;
    const last = k === n - 1 || !(U[k + 2] > U[k + 1]) && k + 1 >= n;
    for (let s = 0; s <= perSpan; s++) { if (s === perSpan && !(k === n - 1)) continue; const t = U[k] + (U[k + 1] - U[k]) * s / perSpan; pts.push(at(Math.min(t, U[n] - 1e-12 * Math.max(1, Math.abs(U[n]))), k)); ts.push(t); }
  }
  return { pts, ts };
}
const d2 = (a, b) => (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2;
function trimTarget(m, arr) {            // -> {p:[x,y,z]} | {t:number} | null
  if (!arr || arr.k !== 'list') return null; let out = null;
  for (const x of arr.v) { if (x.k === 'ref') { const p = readTriple(m, x.v, 'CARTESIAN_POINT'); if (p) return { p }; } else if (x.k === 'typed' && /PARAMETER_VALUE/.test(x.name)) out = { t: numOf(x.args[0]) }; }
  return out;
}
/** Polyline (array of [x,y,z]) for a curve entity; null if unsupported. */
function curvePolyline(m, id) {
  const names = m.names(id);
  if (names.includes('POLYLINE')) { const a = m.args(id, 'POLYLINE'); return a && a[1] && a[1].k === 'list' ? a[1].v.map(r => readTriple(m, r.v, 'CARTESIAN_POINT')).filter(Boolean) : null; }
  if (names.includes('B_SPLINE_CURVE_WITH_KNOTS')) { const g = readBSplineGeom(m, id); return g ? sampleBSpline(g, Math.max(12, g.deg * 6)).pts : null; }
  if (names.includes('LINE')) return null;
  if (names.includes('TRIMMED_CURVE')) {
    const a = m.args(id, 'TRIMMED_CURVE'); if (!a) return null;
    const basis = a[1].k === 'ref' ? a[1].v : 0; const t1 = trimTarget(m, a[2]), t2 = trimTarget(m, a[3]);
    if (!t1 || !t2) return null;
    const g = basis && m.isA(basis, 'B_SPLINE_CURVE_WITH_KNOTS') ? readBSplineGeom(m, basis) : null;
    if (g) {
      const s = sampleBSpline(g, Math.max(16, g.deg * 8));
      const idx = tg => { let bi = 0, bd = Infinity; if (tg.p) s.pts.forEach((p, i) => { const d = d2(p, tg.p); if (d < bd) { bd = d; bi = i; } }); else s.ts.forEach((t, i) => { const d = Math.abs(t - tg.t); if (d < bd) { bd = d; bi = i; } }); return bi; };
      let i1 = idx(t1), i2 = idx(t2); if (i1 > i2) [i1, i2] = [i2, i1];
      const seg = s.pts.slice(i1, i2 + 1);
      if (t1.p && t2.p && seg.length) { const lo = d2(seg[0], t1.p) <= d2(seg[0], t2.p); seg[0] = lo ? t1.p : t2.p; seg[seg.length - 1] = lo ? t2.p : t1.p; }
      return seg;
    }
    if (t1.p && t2.p) return [t1.p, t2.p];           // lines (and other basis curves: chord only)
  }
  return null;
}
function colourOf(m, id) {
  if (!id || !m.has(id)) return null;
  const n = m.names(id);
  if (n.includes('COLOUR_RGB')) { const a = m.args(id, 'COLOUR_RGB'); if (a) return [numOf(a[1]), numOf(a[2]), numOf(a[3])]; }
  if (n.includes('DRAUGHTING_PRE_DEFINED_COLOUR')) { const a = m.args(id, 'DRAUGHTING_PRE_DEFINED_COLOUR'); const k = a && a[0] ? String(a[0].v).toLowerCase() : ''; return NAMED_COLOURS[k] || null; }
  return null;
}
function extractCurves(m) {
  // style per item
  const style = new Map();
  for (const si of m.ofType('STYLED_ITEM')) {
    const a = m.args(si, 'STYLED_ITEM'); if (!a || !a[2] || a[2].k !== 'ref' || !a[1] || a[1].k !== 'list') continue;
    for (const r of a[1].v) if (r.k === 'ref') for (const cs of m.refs(r.v)) if (m.isA(cs, 'CURVE_STYLE')) {
      const ca = m.args(cs, 'CURVE_STYLE'); const col = ca && ca[3] && ca[3].k === 'ref' ? colourOf(m, ca[3].v) : null; if (col) style.set(a[2].v, col);
    }
  }
  // explicit group labels (shape representations reached through a named property_definition)
  const label = new Map();
  for (const sdr of m.ofType('SHAPE_DEFINITION_REPRESENTATION')) {
    const a = m.args(sdr, 'SHAPE_DEFINITION_REPRESENTATION'); if (!a || a[0].k !== 'ref' || a[1].k !== 'ref') continue;
    if (!m.isA(a[0].v, 'PROPERTY_DEFINITION')) continue;
    const pa = m.args(a[0].v, 'PROPERTY_DEFINITION'); const nm = pa && pa[0] ? decodeStr(pa[0].v || '') : ''; if (!nm) continue;
    const ra = m.args(a[1].v, 'SHAPE_REPRESENTATION'); const items = ra && ra[1] && ra[1].k === 'list' ? ra[1].v : [];
    for (const it of items) if (it.k === 'ref') label.set(it.v, nm);
  }
  const curves = [];
  for (const id of m.ofType('COMPOSITE_CURVE')) {
    const a = m.args(id, 'COMPOSITE_CURVE'); if (!a || !a[1] || a[1].k !== 'list') continue;
    const segs = []; let len = 0; const bb = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
    for (const sr of a[1].v) {
      if (sr.k !== 'ref') continue; const sa = m.args(sr.v, 'COMPOSITE_CURVE_SEGMENT'); if (!sa || sa[2].k !== 'ref') continue;
      const pl = curvePolyline(m, sa[2].v); if (!pl || pl.length < 2) continue;
      segs.push(pl);
      for (let i = 0; i < pl.length; i++) { const p = pl[i]; for (let q = 0; q < 3; q++) { if (p[q] < bb[q]) bb[q] = p[q]; if (p[q] > bb[q + 3]) bb[q + 3] = p[q]; } if (i) len += Math.sqrt(d2(pl[i - 1], p)); }
    }
    if (!segs.length) continue;
    const name = decodeStr(a[0].v || '') || '#' + id;
    const group = label.get(id) || name.replace(/[\s._-]*\d+$/, '') || 'Curves';
    curves.push({ id, name, group, color: style.get(id) || null, segs, length: len, bbox: bb, points: segs.reduce((s, x) => s + x.length, 0) });
  }
  const groups = new Map();
  for (const c of curves) { let g = groups.get(c.group); if (!g) groups.set(c.group, g = []); g.push(c); }
  return { curves, groups: [...groups.entries()].map(([name, list]) => ({ name, curves: list })) };
}

/* ------------------------------------------------------------------ */
/* Sample file                                                         */
/* ------------------------------------------------------------------ */

function makeSample() {
  const L = []; let n = 0;
  const add = s => { L.push('#' + (++n) + '=' + s + ';'); return n; };
  const f = x => fmtNum(x);
  const ac = add("APPLICATION_CONTEXT('automotive_design')");
  add("APPLICATION_PROTOCOL_DEFINITION('international standard','ap242_managed_model_based_3d_engineering',2020," + '#' + ac + ')');
  const pc = add("PRODUCT_CONTEXT('',#" + ac + ",'mechanical')");
  const pdc = add("PRODUCT_DEFINITION_CONTEXT('part definition',#" + ac + ",'design')");
  const mm = add('(LENGTH_UNIT() NAMED_UNIT(*) SI_UNIT(.MILLI.,.METRE.))');
  const rad = add('(NAMED_UNIT(*) PLANE_ANGLE_UNIT() SI_UNIT($,.RADIAN.))');
  const sr = add('(NAMED_UNIT(*) SI_UNIT($,.STERADIAN.) SOLID_ANGLE_UNIT())');
  const mw = add('PLANE_ANGLE_MEASURE_WITH_UNIT(PLANE_ANGLE_MEASURE(0.017453292519943295),#' + rad + ')');
  const dex = add('DIMENSIONAL_EXPONENTS(0.,0.,0.,0.,0.,0.,0.)');
  const deg = add("(CONVERSION_BASED_UNIT('DEGREE',#" + mw + ') NAMED_UNIT(#' + dex + ') PLANE_ANGLE_UNIT())');
  const ctx = add("(GEOMETRIC_REPRESENTATION_CONTEXT(3) GLOBAL_UNCERTAINTY_ASSIGNED_CONTEXT((#" + add("UNCERTAINTY_MEASURE_WITH_UNIT(LENGTH_MEASURE(1.E-05),#" + mm + ",'distance_accuracy_value','')") + ')) GLOBAL_UNIT_ASSIGNED_CONTEXT((#' + mm + ',#' + rad + ',#' + sr + ")) REPRESENTATION_CONTEXT('ctx','3D'))");

  const product = (name, cat) => { const p = add("PRODUCT('" + name + "','" + name + "','',(#" + pc + '))'); const pf = add("PRODUCT_DEFINITION_FORMATION('','',#" + p + ')'); return { p, pf }; };
  const pdef = (pf, sub, id) => { const body = "PRODUCT_DEFINITION('" + (id || 'design') + "','',#" + pf + ',#' + pdc + ')'; return add(sub ? '(' + sub + '() ' + body + ')' : body); };

  // ---------- assembly of two blocks (geometry for the 3D view) ----------
  const ax = (x, y, z, dz, dx) => { const pt = add("CARTESIAN_POINT('',(" + [x, y, z].map(f).join(',') + '))'); const a = add("DIRECTION('',(" + dz.map(f).join(',') + '))'); const b = add("DIRECTION('',(" + dx.map(f).join(',') + '))'); return add("AXIS2_PLACEMENT_3D('',#" + pt + ',#' + a + ',#' + b + ')'); };
  const blk = product('BLOCK'); const blkPd = pdef(blk.pf);
  const asm = product('PANEL_ASSY'); const asmPd = pdef(asm.pf);
  const box = (sx, sy, sz) => {
    const P = []; for (const z of [0, sz]) for (const y of [0, sy]) for (const x of [0, sx]) P.push(add("CARTESIAN_POINT('',(" + [x, y, z].map(f).join(',') + '))'));
    const q = [[0, 2, 3, 1], [4, 5, 7, 6], [0, 1, 5, 4], [2, 6, 7, 3], [0, 4, 6, 2], [1, 3, 7, 5]];
    const faces = q.map(ix => { const loop = add("POLY_LOOP('',(" + ix.map(i => '#' + P[i]).join(',') + '))'); const b = add("FACE_BOUND('',#" + loop + ',.T.)'); return add("FACE('',(#" + b + '))'); });
    const sh = add("CLOSED_SHELL('',(" + faces.map(x => '#' + x).join(',') + '))'); return add("FACETED_BREP('block',#" + sh + ')');
  };
  const brep = box(40, 20, 10); const o1 = ax(0, 0, 0, [0, 0, 1], [1, 0, 0]);
  const blkRep = add("(GEOMETRIC_REPRESENTATION_CONTEXT(3) GLOBAL_UNIT_ASSIGNED_CONTEXT((#" + mm + ',#' + rad + ',#' + sr + ")) REPRESENTATION_CONTEXT('',''))");
  const blkShape = add("SHAPE_REPRESENTATION('',(#" + o1 + ',#' + brep + '),#' + ctx + ')');
  const blkPds = add("PRODUCT_DEFINITION_SHAPE('','',#" + blkPd + ')'); add('SHAPE_DEFINITION_REPRESENTATION(#' + blkPds + ',#' + blkShape + ')');
  const o0 = ax(0, 0, 0, [0, 0, 1], [1, 0, 0]);
  const asmShape = add("SHAPE_REPRESENTATION('',(#" + o0 + '),#' + ctx + ')');
  const asmPds = add("PRODUCT_DEFINITION_SHAPE('','',#" + asmPd + ')'); add('SHAPE_DEFINITION_REPRESENTATION(#' + asmPds + ',#' + asmShape + ')');
  [['BLOCK_1', [0, 0, 0], [0, 0, 1], [1, 0, 0]], ['BLOCK_2', [50, 0, 0], [0, 0, 1], [0.7071067811865476, 0.7071067811865476, 0]]].forEach(([nm, loc, dz, dx]) => {
    const it2 = ax(loc[0], loc[1], loc[2], dz, dx);
    const idt = add("ITEM_DEFINED_TRANSFORMATION('','',#" + o1 + ',#' + it2 + ')');
    const rr = add("(REPRESENTATION_RELATIONSHIP('','',#" + blkShape + ',#' + asmShape + ') REPRESENTATION_RELATIONSHIP_WITH_TRANSFORMATION(#' + idt + ') SHAPE_REPRESENTATION_RELATIONSHIP())');
    const na = add("NEXT_ASSEMBLY_USAGE_OCCURRENCE('" + nm + "','" + nm + "','',#" + asmPd + ',#' + blkPd + ',$)');
    const pds = add("PRODUCT_DEFINITION_SHAPE('','',#" + na + ')'); add('CONTEXT_DEPENDENT_SHAPE_REPRESENTATION(#' + rr + ',#' + pds + ')');
  });

  // ---------- composite part per CAx-IF Rec. Practices ----------
  const mat = product('CARBON_UD_T700'); const matPd = pdef(mat.pf);
  const plyProducts = []; const partProd = product('WING_SKIN'); const partPd = pdef(partProd.pf);
  const lamProd = partProd; // ply laminate table and its sequences share the part's formation (Fig. 5)
  const lamTable = pdef(lamProd.pf, 'PLY_LAMINATE_TABLE', 'design');
  // rosette
  const rosA = ax(0, 0, 0, [0, 0, 1], [1, 0, 0]);
  const ros = add("(CARTESIAN_11() REPRESENTATION('ROSETTE_1',(#" + rosA + '),#' + ctx + ') REINFORCEMENT_ORIENTATION_BASIS())');
  const basisProp = add("PROPERTY_DEFINITION('basis','',#" + lamTable + ')'); add('PROPERTY_DEFINITION_REPRESENTATION(#' + basisProp + ',#' + ros + ')');
  const mkPlyStack = (tableId, angles, tag, seqSub, zone) => {
    let prev = tableId; const plies = [];
    angles.forEach((ang, i) => {
      const nn = String(i + 1).padStart(2, '0');
      const pr = product('P-' + nn + '-' + ang + (tag ? '_' + tag : '')); plyProducts.push(pr.p);
      const plyPd = pdef(pr.pf, null, 'design'); plies.push(plyPd);
      const seq = pdef(lamProd.pf, seqSub, 'S-' + nn);
      add("NEXT_ASSEMBLY_USAGE_OCCURRENCE('','','',#" + prev + ',#' + seq + ',$)'); prev = seq;
      add("NEXT_ASSEMBLY_USAGE_OCCURRENCE('','','',#" + seq + ',#' + plyPd + ',$)');
      add("MAKE_FROM_USAGE_OPTION('','','',#" + plyPd + ',#' + matPd + ',1,$,$)'.replace(',$)', ',$)'));
      const m1 = add('(MEASURE_REPRESENTATION_ITEM() MEASURE_WITH_UNIT(PLANE_ANGLE_MEASURE(' + f(ang) + '),#' + deg + ") REPRESENTATION_ITEM('angle'))");
      const ar = add("(PLY_ANGLE_REPRESENTATION() REPRESENTATION('',(#" + m1 + '),#' + ctx + '))');
      const ap = add("PROPERTY_DEFINITION('orientation','',#" + plyPd + ')'); add('PROPERTY_DEFINITION_REPRESENTATION(#' + ap + ',#' + ar + ')');
      add("(PLY_ORIENTATION_ANGLE() REPRESENTATION_RELATIONSHIP('','',#" + ros + ',#' + ar + '))');
      const m2 = add('(MEASURE_REPRESENTATION_ITEM() MEASURE_WITH_UNIT(LENGTH_MEASURE(0.184),#' + mm + ") REPRESENTATION_ITEM('thickness'))");
      const tr = add("REPRESENTATION('',(#" + m2 + '),#' + ctx + ')');
      const tp = add("PROPERTY_DEFINITION('ply thickness','',#" + plyPd + ')'); add('PROPERTY_DEFINITION_REPRESENTATION(#' + tp + ',#' + tr + ')');
    });
    return plies;
  };
  mkPlyStack(lamTable, [0, 45, -45, 90, 90, -45, 45, 0], '', 'PLY_LAMINATE_SEQUENCE_DEFINITION');
  // core sample CS.1 (thickness laminate table + point_zone_shape): 0/90/45/90/0
  const csProd = product('CS.1'); const csTable = pdef(csProd.pf, 'THICKNESS_LAMINATE_TABLE', 'design');
  const csPly = []; let prev = csTable;
  [0, 90, 45, 90, 0].forEach((ang, i) => {
    const nn = String(i + 1).padStart(2, '0'); const pr = product('P-' + nn + '-' + ang + '_CS'); plyProducts.push(pr.p);
    const pd = pdef(pr.pf, null, 'design'); csPly.push(pd);
    add("NEXT_ASSEMBLY_USAGE_OCCURRENCE('','CS.1','',#" + prev + ',#' + pd + ',$)'); prev = pd;
    add("MAKE_FROM_USAGE_OPTION('','','',#" + pd + ',#' + matPd + ',1,$,$)');
    const m1 = add('(MEASURE_REPRESENTATION_ITEM() MEASURE_WITH_UNIT(PLANE_ANGLE_MEASURE(' + f(ang) + '),#' + deg + ") REPRESENTATION_ITEM('angle'))");
    const ar = add("(PLY_ANGLE_REPRESENTATION() REPRESENTATION('',(#" + m1 + '),#' + ctx + '))');
    const ap = add("PROPERTY_DEFINITION('orientation','',#" + pd + ')'); add('PROPERTY_DEFINITION_REPRESENTATION(#' + ap + ',#' + ar + ')');
    const m2 = add('(MEASURE_REPRESENTATION_ITEM() MEASURE_WITH_UNIT(LENGTH_MEASURE(0.25),#' + mm + ") REPRESENTATION_ITEM('thickness'))");
    const tr = add("REPRESENTATION('',(#" + m2 + '),#' + ctx + ')');
    const tp = add("PROPERTY_DEFINITION('ply thickness','',#" + pd + ')'); add('PROPERTY_DEFINITION_REPRESENTATION(#' + tp + ',#' + tr + ')');
  });
  const cpt = add("CARTESIAN_POINT('',(120.,10.,0.))");
  const zrep = add("(POINT_ZONE_SHAPE() REPRESENTATION('',(#" + cpt + '),#' + ctx + ') SHAPE_REPRESENTATION())');
  const csPds = add("PRODUCT_DEFINITION_SHAPE('','',#" + csTable + ')'); add('SHAPE_DEFINITION_REPRESENTATION(#' + csPds + ',#' + zrep + ')');
  // categories
  add("PRODUCT_RELATED_PRODUCT_CATEGORY('ply','',(" + plyProducts.map(x => '#' + x).join(',') + '))');
  add("PRODUCT_RELATED_PRODUCT_CATEGORY('filament_assembly','',(#" + mat.p + '))');
  add("PRODUCT_RELATED_PRODUCT_CATEGORY('ply_laminate','',(#" + partProd.p + '))');
  add("PRODUCT_RELATED_PRODUCT_CATEGORY('Part','',(#" + partProd.p + ',#' + blk.p + ',#' + asm.p + '))');

  const header = [
    "FILE_DESCRIPTION(('Sample AP242 assembly with composite data','CAx-IF Rec.Pracs.---Composite Materials---4.3---2025-10-02'),'2;1')",
    "FILE_NAME('sample_composites.stp','2026-12-21T00:00:00',('author'),('org'),'step-viewer','step-viewer','')",
    "FILE_SCHEMA(('AP242_MANAGED_MODEL_BASED_3D_ENGINEERING_MIM_LF { 1 0 10303 442 1 1 4 }'))"
  ];
  return 'ISO-10303-21;\nHEADER;\n' + header.map(h => h + ';').join('\n') + '\nENDSEC;\nDATA;\n' + L.join('\n') + '\nENDSEC;\nEND-ISO-10303-21;\n';
}

const API = { extractCurves, readRosettes, StepModel, parseBody, serBody, decodeStr, analyzeComposites, laminateShorthand, buildAssembly, setInstanceTransform, setProductFields, readPlacement, toEuler, fromEuler, makeSample, fmtNum, quickNames, splitStatements };
if (typeof module !== 'undefined' && module.exports) module.exports = API; else root.StepCore = API;
})(typeof self !== 'undefined' ? self : this);
