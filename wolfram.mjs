/**
 * MyST JavaScript plugin embedding interactive Wolfram Language output.
 *
 * A behaviour-for-behaviour port of the MyST-facing half of wolfram.py, kept
 * as a JavaScript plugin because MyST resolves plugin paths with
 * `allowRemote: info.type !== 'executable'` -- only a .mjs can be loaded from
 * a URL, so consuming projects need copy nothing at all:
 *
 *     project:
 *       plugins:
 *         - https://raw.githubusercontent.com/matsci-education/jupyterbook-wolfram-plugin/main/wolfram.mjs
 *
 * Registers the `wolfram` and `wolfram-notebook` directives plus the
 * `wolfram-cloud` document transform. Each cell resolves to a public Wolfram
 * Cloud object -- via the committed manifest in
 * .jupyter-book-wolfram/deployments.json, a `:url:` option, or an opt-in
 * wolframscript CloudPublish -- and is replaced with an anywidget node
 * rendered client-side by wolfram-notebook.mjs.
 *
 * Page semantics, cell digests, the marker grammar, the manifest format and
 * the emitted AST are all identical to wolfram.py; the two plugins are
 * interchangeable on the same content and the same manifest. wolfram.py
 * remains the authoring CLI (--scaffold, --hash, --hash-chain, --record),
 * which is why the cache-miss admonition still points at it.
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TRANSFORM_NAME = 'wolfram-cloud';
const WOLFRAM_DIRECTIVE = 'wolfram';
const NOTEBOOK_DIRECTIVE = 'wolfram-notebook';
const CELL_NODE = 'wolframCell';
const GENERATED_DIR = '.jupyter-book-wolfram';
const MANIFEST_NAME = 'deployments.json';
const WIDGET_CLASS = 'wolfram-cloud-widget';
const WIDGET_NAME = 'wolfram-notebook.mjs';
// MyST fetches and content-hashes a URL `esm` at build time (and rewrites
// github.com/blob URLs to raw), so consuming projects copy nothing.
const WIDGET_URL =
  'https://raw.githubusercontent.com/matsci-education/' +
  'jupyterbook-wolfram-plugin/main/wolfram-notebook.mjs';
const ESM_ENV = 'JUPYTER_BOOK_WOLFRAM_ESM';
const DEPLOY_ENV = 'JUPYTER_BOOK_WOLFRAM_DEPLOY';
const CLOUD_PATH_ENV = 'JUPYTER_BOOK_WOLFRAM_CLOUD_PATH';
const CLOUD_BASE_ENV = 'JUPYTER_BOOK_WOLFRAM_CLOUD_BASE';
const DEFAULT_CLOUD_PATH = 'myst-widgets';
const DEPLOY_TIMEOUT_SECONDS = 600;
const URL_MARKER = 'MYST_WOLFRAM_URL';
const ERROR_MARKER = 'MYST_WOLFRAM_ERROR';
// The authoring CLI that implements --record. Deliberately not derived from
// this module's own name: a .mjs cannot record deployments, wolfram.py can.
const CLI_NAME = 'wolfram.py';

// In-code output tag, mirroring Jupyter/MyST cell magic: a full-line WL comment
// `(* #| deploy *)` or `(* #| label: app:some-label *)`. Lines before the
// marker are setup; the region after it is evaluated and its value deployed.
// Untagged cells are definitions-only (no widget).
const MARKER_RE = /^\s*\(\*\s*#\|\s*(?:label:\s*(\S[^*]*?)|deploy)\s*\*\)\s*$/;
// Hashing canonicalizes marker lines to this sentinel so renaming a label
// never invalidates a deployment, while moving/adding/removing the marker does.
const MARKER_SENTINEL = '(*#|deploy*)';

// Directive option -> wolfram-notebook-embedder attribute (model key).
// Iteration order is load-bearing: it fixes the key order of the emitted model.
const DISPLAY_OPTION_MODEL_KEYS = {
  width: 'width',
  'max-height': 'maxHeight',
  border: 'showBorder',
  interact: 'allowInteract',
  progress: 'showRenderProgress',
  shadow: 'useShadowDOM',
  css: 'css',
};
const DISPLAY_OPTION_SPECS = {
  width: { type: Number },
  'max-height': { type: Number },
  border: { type: Boolean },
  interact: { type: Boolean },
  progress: { type: Boolean },
  shadow: { type: Boolean },
  css: { type: String },
  class: { type: String },
};
const DISPLAY_OPTION_NAMES = Object.keys(DISPLAY_OPTION_SPECS);

// ---------------------------------------------------------------------------
// Text helpers. These mirror wolfram.py exactly; the digests they feed key the
// committed manifest, so any drift silently invalidates every deployment.
// ---------------------------------------------------------------------------

/** Python str.strip(): whitespace at both ends. */
function strip(value) {
  return value.replace(/^\s+/, '').replace(/\s+$/, '');
}

/** Python str.rstrip(). */
function rstrip(value) {
  return value.replace(/\s+$/, '');
}

/**
 * Python str.splitlines(): no trailing empty element for a trailing newline,
 * and an empty string yields no lines at all. `String.split` does neither.
 */
function splitLines(value) {
  if (value === '') return [];
  const lines = value.split(/\r\n|\r|\n/);
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function normalizeCode(code) {
  return splitLines(strip(code))
    .map((line) => (MARKER_RE.test(line) ? MARKER_SENTINEL : rstrip(line)))
    .join('\n');
}

/** Split a cell body at its output marker: [setup, tagged, label]. */
function parseMarker(code) {
  const lines = splitLines(code);
  const hits = [];
  lines.forEach((line, index) => {
    const match = MARKER_RE.exec(line);
    if (match) hits.push([index, match]);
  });
  if (hits.length === 0) return [code, null, null];
  if (hits.length > 1) {
    throw new Error('at most one (* #| deploy/label *) marker per {wolfram} cell');
  }
  const [index, match] = hits[0];
  const tagged = strip(lines.slice(index + 1).join('\n'));
  if (!tagged) {
    throw new Error('the (* #| ... *) marker must be followed by the expression to deploy');
  }
  const label = strip(match[1] ?? '') || null;
  return [strip(lines.slice(0, index).join('\n')), tagged, label];
}

/** The echoed code fence hides marker lines (like Jupyter hides #| lines). */
function displayCode(code) {
  return strip(splitLines(code).filter((line) => !MARKER_RE.test(line)).join('\n'));
}

/** mystmd normalizeLabel: collapse whitespace, strip quotes, lowercase. */
function normalizeIdentifier(label) {
  const collapsed = label.replace(/[\t\n\r ]+/g, ' ');
  return strip(collapsed.replace(/['‘’"“”]+/g, '')).toLowerCase();
}

function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

/** Chained digests: digest N covers cells 1..N (joined with NUL). */
function chainHashes(codes) {
  const normalized = codes.map(normalizeCode);
  return normalized.map((_, index) =>
    sha256Hex(Buffer.from(normalized.slice(0, index + 1).join('\0'), 'utf-8')).slice(0, 16),
  );
}

function fileHash(filePath) {
  return sha256Hex(fs.readFileSync(filePath)).slice(0, 16);
}

// ---------------------------------------------------------------------------
// Project layout and the deployment manifest
// ---------------------------------------------------------------------------

/** MyST runs plugins from the project dir; walk up to be safe. */
function bookSourceRoot() {
  let current = path.resolve(process.cwd());
  for (;;) {
    if (fs.existsSync(path.join(current, 'myst.yml'))) return current;
    const parent = path.dirname(current);
    if (parent === current) return path.resolve(process.cwd());
    current = parent;
  }
}

function manifestPath() {
  return path.join(bookSourceRoot(), GENERATED_DIR, MANIFEST_NAME);
}

function loadManifest() {
  const file = manifestPath();
  if (!fs.existsSync(file)) return { version: 1, deployments: {} };
  const manifest = JSON.parse(fs.readFileSync(file, 'utf-8'));
  if (typeof manifest.deployments !== 'object' || manifest.deployments === null) {
    manifest.deployments = {};
  }
  return manifest;
}

/**
 * Python's json.dump defaults to ensure_ascii=True, so a manifest written by
 * wolfram.py escapes every non-ASCII character. Match it byte for byte, or the
 * two plugins would fight over the file on every build.
 */
function toAsciiJson(value) {
  return JSON.stringify(value, null, 2).replace(
    /[\u0080-\uffff]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

/** Merge-then-atomic-replace; entries are content-keyed so merges are idempotent. */
function saveDeployments(entries) {
  const file = manifestPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const manifest = loadManifest();
  const merged = { ...manifest.deployments, ...entries };
  const sorted = {};
  for (const digest of Object.keys(merged).sort()) sorted[digest] = merged[digest];
  manifest.deployments = sorted;
  const temporary = path.join(
    path.dirname(file),
    `.${path.basename(file)}.${process.pid}.tmp`,
  );
  try {
    fs.writeFileSync(temporary, `${toAsciiJson(manifest)}\n`, 'utf-8');
    fs.renameSync(temporary, file);
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Node construction. Field insertion order fixes the key order of the emitted
// JSON, so it mirrors wolfram.py field for field.
// ---------------------------------------------------------------------------

function nodePosition(data) {
  const node = data?.node;
  const position = node && typeof node === 'object' ? node.position : undefined;
  // wolfram.py hands MyST a fresh object per node via JSON; clone so two nodes
  // built from one cell never alias a single position object.
  return position === undefined ? null : structuredClone(position);
}

/**
 * Where the browser-side widget comes from. A sibling copy at the book root
 * wins (this repo, and any project that prefers to vendor the widget for
 * offline builds); otherwise the published URL.
 */
function defaultEsm() {
  const override = process.env[ESM_ENV];
  if (override) return override;
  if (fs.existsSync(path.join(bookSourceRoot(), WIDGET_NAME))) return `/${WIDGET_NAME}`;
  return WIDGET_URL;
}

function widgetModel(url, options) {
  const model = { url };
  for (const [option, modelKey] of Object.entries(DISPLAY_OPTION_MODEL_KEYS)) {
    const value = options[option];
    if (value !== undefined && value !== null) model[modelKey] = value;
  }
  return model;
}

function anywidgetNode(url, options, digest, index, position) {
  const cssClass = strip(`${WIDGET_CLASS} ${options.class ?? ''}`);
  return {
    type: 'anywidget',
    id: `wolfram-${digest}-${index}`,
    esm: defaultEsm(),
    model: widgetModel(url, options),
    class: cssClass,
    position,
  };
}

function codeNode(code, position) {
  return { type: 'code', lang: 'mathematica', value: code, position };
}

function textNode(value) {
  return { type: 'text', value };
}

function placeholderAdmonition(code, digest, position) {
  const remedy =
    `No cloud object is recorded for this cell (digest ${digest}). Either ` +
    `build with ${DEPLOY_ENV}=1 on a machine with a licensed wolframscript, ` +
    'add a :url: option pointing at a public Wolfram Cloud object, or record ' +
    `an existing deployment with: ./${CLI_NAME} --record <url> --digest ${digest}`;
  const children = [
    { type: 'admonitionTitle', children: [textNode('Wolfram widget not deployed')] },
    { type: 'paragraph', children: [textNode(remedy)] },
  ];
  if (code) children.push(codeNode(code, null));
  return { type: 'admonition', kind: 'warning', children, position };
}

// ---------------------------------------------------------------------------
// Deployment (opt-in, needs a licensed wolframscript)
// ---------------------------------------------------------------------------

/** Escape a JS string into a WL string literal (backslashes, quotes). */
function wlString(value) {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function which(command) {
  const entries = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  for (const dir of entries) {
    const candidate = path.join(dir, command);
    try {
      if (fs.statSync(candidate).isFile()) {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      }
    } catch {
      // not here; keep looking
    }
  }
  return null;
}

function deployEnabled() {
  // PATH presence alone is deliberately insufficient: an unlicensed
  // wolframscript can hang on activation, so deployment is strictly opt-in.
  return process.env[DEPLOY_ENV] === '1' && which('wolframscript') !== null;
}

function cloudConfig() {
  const raw = process.env[CLOUD_PATH_ENV] ?? DEFAULT_CLOUD_PATH;
  return [raw.replace(/^\/+/, '').replace(/\/+$/, ''), process.env[CLOUD_BASE_ENV]];
}

function publishCall(expr, cloudPath, digest, cloudBase) {
  let options = 'IncludeDefinitions -> True';
  if (cloudBase) options += `, CloudBase -> ${wlString(cloudBase)}`;
  const marker = wlString(`${URL_MARKER}[${digest}]=`);
  return `Print[${marker} <> First[CloudPublish[${expr}, ${wlString(cloudPath)}, ${options}]]]`;
}

/**
 * One wolframscript session per page: evaluate every code cell in document
 * order (so definitions carry across), publishing only the unresolved ones;
 * standalone .nb deployments are appended at the end.
 */
function buildDriver(tmp, cells, publish) {
  const [cloudPrefix, cloudBase] = cloudConfig();
  const lines = [];
  for (const cell of cells) {
    if (cell.isNotebook || cell.error) continue;
    if (!cell.code) continue;
    if (publish.has(cell.digest) && cell.tagged !== null) {
      // Setup evaluates in the page session; the tagged region's value is
      // captured and published, with a guard against Null (a stray trailing
      // semicolon would otherwise deploy an empty notebook).
      if (cell.setup) {
        const setupFile = path.join(tmp, `setup-${cell.digest}.wl`);
        fs.writeFileSync(setupFile, `${cell.setup}\n`, 'utf-8');
        lines.push(`Get[${wlString(setupFile)}];`);
      }
      const taggedFile = path.join(tmp, `tagged-${cell.digest}.wl`);
      fs.writeFileSync(taggedFile, `${cell.tagged}\n`, 'utf-8');
      lines.push(`MystWolfram\`Result = Get[${wlString(taggedFile)}];`);
      const nullMessage = wlString(
        `${ERROR_MARKER}[${cell.digest}]=` +
          'tagged region evaluated to Null (trailing semicolon?)',
      );
      lines.push(
        `If[MystWolfram\`Result === Null, Print[${nullMessage}], ` +
          publishCall(
            'MystWolfram`Result',
            `${cloudPrefix}/wolfram-${cell.digest}`,
            cell.digest,
            cloudBase,
          ) +
          ']',
      );
    } else {
      // Definitions-only, cached, or :url: cell: evaluate the whole body
      // (marker lines are comments) so its definitions reach later cells.
      const cellFile = path.join(tmp, `cell-${cell.digest}.wl`);
      fs.writeFileSync(cellFile, `${cell.code}\n`, 'utf-8');
      lines.push(`Get[${wlString(cellFile)}];`);
    }
  }
  for (const cell of cells) {
    if (!cell.isNotebook || cell.error || !publish.has(cell.digest)) continue;
    let expr = `Import[${wlString(path.resolve(cell.nbPath()))}, "NB"]`;
    if (cell.options['hide-input']) {
      expr = `(${expr}) /. Cell[c_, "Input", o___] :> Cell[c, "Input", CellOpen -> False, o]`;
    }
    lines.push(
      publishCall(expr, `${cloudPrefix}/wolfram-nb-${cell.digest}`, cell.digest, cloudBase),
    );
  }
  const driver = path.join(tmp, 'deploy-page.wl');
  fs.writeFileSync(driver, `${lines.join('\n')}\n`, 'utf-8');
  return driver;
}

function log(message) {
  process.stderr.write(`[wolfram] ${message}\n`);
}

/** Run the page session and return manifest entries for published cells. */
function deployPage(cells, publish) {
  const [cloudPrefix, cloudBase] = cloudConfig();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'myst-wolfram-'));
  let result;
  try {
    const driver = buildDriver(tmp, cells, publish);
    result = spawnSync('wolframscript', ['-file', driver], {
      encoding: 'utf-8',
      timeout: DEPLOY_TIMEOUT_SECONDS * 1000,
      maxBuffer: 64 * 1024 * 1024,
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  if (result.error) {
    log(`wolframscript failed: ${result.error.message}`);
    return {};
  }
  if (result.status !== 0) {
    log(`wolframscript exited ${result.status}: ${strip(result.stderr ?? '')}`);
    return {};
  }

  const urls = {};
  for (const line of splitLines(result.stdout ?? '')) {
    if (line.startsWith(`${URL_MARKER}[`)) {
      const rest = line.slice(URL_MARKER.length + 1);
      const at = rest.indexOf(']=');
      if (at !== -1) urls[rest.slice(0, at)] = strip(rest.slice(at + 2));
    } else if (line.startsWith(`${ERROR_MARKER}[`)) {
      const rest = line.slice(ERROR_MARKER.length + 1);
      const at = rest.indexOf(']=');
      if (at !== -1) {
        log(`deployment of ${rest.slice(0, at)} failed: ${strip(rest.slice(at + 2))}`);
      }
    }
  }

  const entries = {};
  const now = `${new Date().toISOString().slice(0, 19)}+00:00`;
  for (const cell of cells) {
    const digest = cell.digest;
    if (!publish.has(digest)) continue;
    const url = urls[digest];
    if (!url) {
      log(`no ${URL_MARKER} line for ${digest}`);
      continue;
    }
    const kind = cell.isNotebook ? 'wolfram-nb' : 'wolfram';
    const entry = {
      url,
      cloudPath: `${cloudPrefix}/${kind}-${digest}`,
      deployed: now,
    };
    if (cloudBase) entry.cloudBase = cloudBase;
    if (cell.isNotebook) entry.source = String(cell.nbRaw);
    else entry.code = normalizeCode(cell.code);
    entries[digest] = entry;
  }
  return entries;
}

// ---------------------------------------------------------------------------
// Cells
// ---------------------------------------------------------------------------

/** One collected wolframCell, resolved in page (document) order. */
class Cell {
  constructor(node) {
    this.options = { ...(node.options ?? {}) };
    this.code = String(node.value ?? '');
    this.nbRaw = node.nbPath ?? null;
    this.position = node.position ?? null;
    this.digest = null;
    this.url = strip(String(this.options.url ?? '')) || null;
    this.error = null;
    try {
      const [setup, tagged, label] = parseMarker(this.code);
      this.setup = setup;
      this.tagged = tagged;
      this.markerLabel = label;
    } catch (error) {
      this.setup = this.code;
      this.tagged = null;
      this.markerLabel = null;
      this.error = error.message;
    }
  }

  get isNotebook() {
    return this.nbRaw !== null;
  }

  /** Only tagged code cells (and .nb embeds) produce a cloud object. */
  get deployable() {
    return this.isNotebook || this.tagged !== null;
  }

  get wantsOutput() {
    return this.deployable || this.url !== null;
  }

  nbPath() {
    return this.nbRaw ? path.join(bookSourceRoot(), String(this.nbRaw)) : null;
  }
}

/** Fill in each cell's digest and url (manifest, then opt-in deployment). */
function resolvePage(cells) {
  const codeCells = cells.filter((cell) => !cell.isNotebook);
  const digests = chainHashes(codeCells.map((cell) => cell.code));
  codeCells.forEach((cell, index) => {
    cell.digest = digests[index];
  });
  for (const cell of cells) {
    if (!cell.isNotebook) continue;
    const nbPath = cell.nbPath();
    if (!fs.existsSync(nbPath)) cell.error = `notebook file not found: ${cell.nbRaw}`;
    else cell.digest = fileHash(nbPath);
  }

  const manifest = loadManifest();
  for (const cell of cells) {
    if (cell.url === null && cell.error === null) {
      const entry = manifest.deployments[cell.digest];
      if (entry && typeof entry === 'object') cell.url = entry.url ?? null;
    }
  }

  const publish = new Set(
    cells
      .filter(
        (cell) =>
          cell.url === null && cell.error === null && cell.deployable && !cell.options.defer,
      )
      .map((cell) => cell.digest),
  );
  if (publish.size && deployEnabled()) {
    const entries = deployPage(cells, publish);
    if (Object.keys(entries).length) {
      saveDeployments(entries);
      for (const cell of cells) {
        if (entries[cell.digest]) cell.url = entries[cell.digest].url;
      }
    }
  }
}

/**
 * Attach the marker label as a cross-reference target; a :caption: wraps the
 * widget in a figure container (numbered by mystmd's enumeration).
 */
function labeledOutput(widget, cell) {
  const label = cell.markerLabel;
  const caption = strip(String(cell.options.caption ?? ''));
  if (caption) {
    const container = {
      type: 'container',
      kind: 'figure',
      children: [
        widget,
        {
          type: 'caption',
          children: [{ type: 'paragraph', children: [textNode(caption)] }],
        },
      ],
      position: cell.position,
    };
    if (label) {
      container.label = label;
      container.identifier = normalizeIdentifier(label);
    }
    return container;
  }
  if (label) {
    widget.label = label;
    widget.identifier = normalizeIdentifier(label);
  }
  return widget;
}

function cellOutputNodes(cell, index) {
  const nodes = [];
  if (cell.options.echo && cell.code) {
    nodes.push(codeNode(displayCode(cell.code), cell.position));
  }
  if (cell.error) {
    nodes.push(
      placeholderAdmonition(`(* ${cell.error} *)`, cell.digest ?? 'invalid-cell', cell.position),
    );
  } else if (!cell.wantsOutput) {
    // untagged cell: definitions only, fence (if echoed) but no widget
  } else if (cell.url) {
    const widget = anywidgetNode(cell.url, cell.options, cell.digest, index, cell.position);
    nodes.push(labeledOutput(widget, cell));
  } else {
    nodes.push(
      placeholderAdmonition(
        displayCode(cell.code) || String(cell.nbRaw ?? ''),
        cell.digest,
        cell.position,
      ),
    );
  }
  return nodes;
}

// ---------------------------------------------------------------------------
// Tree walking
// ---------------------------------------------------------------------------

function collectCellNodes(tree) {
  const nodes = [];
  const visit = (node) => {
    if (node.type === CELL_NODE) nodes.push(node);
    for (const child of node.children ?? []) {
      if (child && typeof child === 'object') visit(child);
    }
  };
  visit(tree);
  return nodes;
}

function replaceNodes(node, replacements) {
  const children = node.children;
  if (!Array.isArray(children)) return;
  const next = [];
  for (const child of children) {
    if (child && typeof child === 'object' && replacements.has(child)) {
      next.push(...replacements.get(child));
      continue;
    }
    if (child && typeof child === 'object') replaceNodes(child, replacements);
    next.push(child);
  }
  node.children = next;
}

function transformDocument(tree) {
  const nodes = collectCellNodes(tree);
  if (nodes.length === 0) return;
  const cells = nodes.map((node) => new Cell(node));
  resolvePage(cells);
  const replacements = new Map();
  nodes.forEach((node, index) => {
    replacements.set(node, cellOutputNodes(cells[index], index));
  });
  replaceNodes(tree, replacements);
}

// ---------------------------------------------------------------------------
// Plugin surface
// ---------------------------------------------------------------------------

/**
 * wolfram.py rejects unknown options itself because the executable protocol
 * hands it whatever MyST parsed. A JS directive never sees an unknown option
 * -- MyST drops it and warns -- so this only reports the case where a spec and
 * this list disagree.
 */
function rejectUnknownOptions(options, allowed, directive, vfile, node) {
  const unknown = Object.keys(options)
    .filter((name) => !allowed.includes(name))
    .sort();
  if (unknown.length === 0) return false;
  const message = vfile.message(
    `Unknown option(s) for {${directive}}: ${unknown.join(', ')}`,
    node,
  );
  message.fatal = true;
  return true;
}

function fail(vfile, node, reason) {
  const message = vfile.message(reason, node);
  message.fatal = true;
  return [];
}

const wolframDirective = {
  name: WOLFRAM_DIRECTIVE,
  doc:
    'Embed interactive Wolfram Language output as a client-side Wolfram Cloud ' +
    'widget. All cells on a page share one kernel session at deploy time ' +
    '(document order). Tag the expression to deploy with a full-line comment ' +
    '`(* #| deploy *)` or `(* #| label: my-label *)` (the label makes the widget ' +
    'a cross-reference target; add :caption: for a numbered figure). Untagged ' +
    'cells are definitions-only. Use SaveDefinitions->True in Manipulate when it ' +
    'relies on helper definitions.',
  options: {
    ...DISPLAY_OPTION_SPECS,
    url: { type: String },
    echo: { type: Boolean },
    caption: { type: String },
    defer: { type: Boolean },
  },
  body: {
    type: String,
    required: false,
    doc: 'Wolfram Language code (optional when the url option is set).',
  },
  run(data, vfile) {
    const options = { ...(data.options ?? {}) };
    const position = nodePosition(data);
    const allowed = [...DISPLAY_OPTION_NAMES, 'url', 'echo', 'caption', 'defer'];
    if (rejectUnknownOptions(options, allowed, WOLFRAM_DIRECTIVE, vfile, data.node)) return [];
    const code = strip(String(data.body ?? ''));
    if (!code && !strip(String(options.url ?? ''))) {
      return fail(vfile, data.node, '{wolfram} requires a code body or the url option');
    }
    try {
      parseMarker(code); // surface marker errors at directive-parse time
    } catch (error) {
      return fail(vfile, data.node, error.message);
    }
    return [{ type: CELL_NODE, value: code, options, position }];
  },
};

const wolframNotebookDirective = {
  name: NOTEBOOK_DIRECTIVE,
  doc:
    'Embed a full Wolfram notebook: either a public Wolfram Cloud URL or a ' +
    'repo-local .nb file (deployed to the cloud when deployment is enabled).',
  arg: {
    type: String,
    required: true,
    doc: 'Public cloud object URL or repo-local .nb path.',
  },
  options: { ...DISPLAY_OPTION_SPECS, 'hide-input': { type: Boolean } },
  run(data, vfile) {
    const options = { ...(data.options ?? {}) };
    const position = nodePosition(data);
    const allowed = [...DISPLAY_OPTION_NAMES, 'hide-input'];
    if (rejectUnknownOptions(options, allowed, NOTEBOOK_DIRECTIVE, vfile, data.node)) return [];
    const arg = strip(String(data.arg ?? ''));
    if (!arg) {
      return fail(
        vfile,
        data.node,
        '{wolfram-notebook} requires a cloud URL or local .nb path argument',
      );
    }
    if (arg.startsWith('http://') || arg.startsWith('https://')) {
      const startLine = data.node?.position?.start?.line ?? 0;
      const digest = sha256Hex(Buffer.from(`${arg}\0${startLine}`, 'utf-8')).slice(0, 16);
      return [anywidgetNode(arg, options, digest, 0, position)];
    }
    // Local .nb: resolved (manifest/deploy/placeholder) in the transform.
    return [{ type: CELL_NODE, nbPath: arg, options, position }];
  },
};

const wolframCloudTransform = {
  name: TRANSFORM_NAME,
  doc: 'Resolve wolfram cells to deployed cloud objects and anywidget nodes.',
  stage: 'document',
  plugin: () => (tree) => {
    transformDocument(tree);
  },
};

const plugin = {
  name: 'MyST Wolfram',
  directives: [wolframDirective, wolframNotebookDirective],
  transforms: [wolframCloudTransform],
};

export default plugin;
