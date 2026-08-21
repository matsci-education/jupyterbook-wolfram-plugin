# jupyterbook-wolfram-plugin

A [MyST / Jupyter Book](https://mystmd.org) plugin for **interactive Wolfram Language
widgets**, rendered client-side from the Wolfram Cloud — readers need no Wolfram Engine,
and neither do co-authors or CI.

This repository is both the plugin and its own demo site: `myst start` here builds the
pages in [`01.classical_mechanics.md`](01.classical_mechanics.md) and
[`02.notebook_embedding.md`](02.notebook_embedding.md) with live widgets and no Wolfram
tooling installed.

## Requirements

- `mystmd` ≥ 1.10 (the plugin emits the `anywidget` AST node, alpha as of mystmd 1.10).
- A site template that renders anywidget nodes (`book-theme` and `article-theme` do).
- Python 3 — standard library only, no dependencies.
- `wolframscript` (licensed) **only** for deploying new cells and for `--scaffold`.

## Installation

MyST loads executable plugins from local files only — it will not fetch a `.py` plugin
from a URL — so copy `wolfram.py` into your project:

```sh
curl -O https://raw.githubusercontent.com/matsci-education/jupyterbook-wolfram-plugin/main/wolfram.py
chmod +x wolfram.py
```

```yaml
# myst.yml
project:
  plugins:
    - type: executable
      path: wolfram.py
```

That is the only file you copy. The browser-side widget is **not** vendored: the plugin
points MyST's `esm` field at
[`wolfram-notebook.mjs`](wolfram-notebook.mjs)'s published URL, and MyST fetches and
content-hashes it into your site at build time. To vendor it anyway — for offline builds,
or while hacking on the widget — drop a copy named `wolfram-notebook.mjs` next to your
`myst.yml` and the plugin will prefer it automatically.

## How it works

The plugin registers two directives and a document transform:

- `{wolfram}` — a Wolfram Language cell. All `{wolfram}` cells on a page share one kernel
  session at deploy time and are evaluated in document order, so later cells see earlier
  definitions. Tag the expression to deploy with a full-line comment marker:

  ```
  :::{wolfram}
  :echo: true

  (* #| label: app:my-widget *)
  Manipulate[Plot[Sin[a x], {x, 0, 10}], {a, 1, 5}]
  :::
  ```

  `(* #| deploy *)` deploys without a label; a label makes the widget a MyST
  cross-reference target, and adding `:caption:` wraps it in a numbered figure. Untagged
  cells are definitions-only (no widget).

- `{wolfram-notebook}` — embed a full notebook, either a public Wolfram Cloud URL or a
  repo-local `.nb` file.

Each deployable cell resolves to a public Wolfram Cloud object recorded in the committed
manifest [`.jupyter-book-wolfram/deployments.json`](.jupyter-book-wolfram/deployments.json),
keyed by a content digest.

### Display options

Both directives accept `width`, `max-height`, `border`, `interact`, `progress`, `shadow`,
`css`, and `class`, which map onto
[wolfram-notebook-embedder](https://github.com/WolframResearch/wolfram-notebook-embedder)
attributes. `{wolfram}` additionally accepts `url`, `echo`, `caption`, and `defer`;
`{wolfram-notebook}` accepts `hide-input`.

## Building

```sh
myst start        # or: myst build
```

No Wolfram tooling is needed for a normal build: cached deployments come from the
manifest, and any cache miss renders a warning admonition instead of failing.

### Deploying changed cells

Deployment is strictly opt-in and needs a licensed `wolframscript` on PATH:

```sh
JUPYTER_BOOK_WOLFRAM_DEPLOY=1 myst build
```

New/changed cells are published with `CloudPublish` and the manifest is updated — commit
it. Cell digests are *chained* (cell N's digest covers cells 1..N on the page), so editing
an earlier cell invalidates later deployments on that page. Renaming a label does not.

You can also record an existing cloud object by hand:

```sh
./wolfram.py --record <url> --digest <digest-from-placeholder-box>
```

## Authoring: converting a notebook to a page

`--scaffold` extracts a `.nb` into an editable MyST page (needs `wolframscript`):

```sh
./wolfram.py --scaffold notebooks/classical-mechanics.nb -o 02.my_page.md
```

The conversion is best-effort and made for hand-finishing:

- Headings, prose, and list cells become markdown; the first title/chapter heading
  becomes the page title.
- Code cells become `{wolfram}` directives — add a `(* #| deploy/label *)` marker to the
  ones you want deployed.
- **Code-style cells and Input cells marked `InitializationCell->True`** are hoisted to
  the top of the page as `:echo: false` directives: they run in the page's kernel session
  but don't appear on the page. They are ordered least-dependent first (a lexical
  heuristic on defined/used symbols; notebook order breaks ties).
- **TeX-assistant equations** (`TemplateBox[..., "TeXAssistantTemplate"]`) are replaced
  with their LaTeX source: inline `$...$` when mixed into a sentence, a `:::{math}` block
  when the equation is the entire cell.
- **Opaque payloads** (`GraphicsBox`, `CompressedData`, `FrameBox`, and friends) are
  elided and replaced with a comment saying what was omitted — pasted graphics can be tens
  of kilobytes of box data that no human should scroll past.
- Typeset cells and unknown styles are kept under a `<!-- TODO -->` comment for review,
  never silently dropped.

Two fixture notebooks exercise these conversions and make handy references:

- `notebooks/classical_mechanics_with_test_cases.nb` — TeX-assistant equations
  (standalone and inline) plus Code/initialization cells deliberately out of dependency
  order.
- `notebooks/example_with_latex_in_cell.nb` — a TeX-assistant equation embedded inline in
  a heading cell.

## Other CLI helpers

```sh
./wolfram.py                        # print the plugin spec (what MyST queries)
./wolfram.py --hash < cell.wl       # digest of a single cell
./wolfram.py --hash-chain < cells.wl  # chained digests; separate cells with a line of %%
```

## Repository layout

| Path | What it is |
| --- | --- |
| `wolfram.py` | The plugin: directives, transform, deploy logic, and authoring CLI |
| `wolfram-notebook.mjs` | Client-side anywidget renderer |
| `myst.yml` | Demo site config; loads the local plugin |
| `.jupyter-book-wolfram/deployments.json` | Committed manifest of deployed cloud objects |
| `notebooks/` | Source `.nb` notebooks for scaffolding/embedding, including scaffold fixtures |
| `index.md`, `01.*.md`, `02.*.md` | Demo pages |

## Environment variables

| Variable | Effect |
| --- | --- |
| `JUPYTER_BOOK_WOLFRAM_DEPLOY=1` | Enable cloud deployment during build |
| `JUPYTER_BOOK_WOLFRAM_CLOUD_PATH` | Cloud object path prefix (default `myst-widgets`) |
| `JUPYTER_BOOK_WOLFRAM_CLOUD_BASE` | Alternate `CloudBase` |
| `JUPYTER_BOOK_WOLFRAM_ESM` | Override the widget ESM path or URL |

## Roadmap

MyST only allows *JavaScript* plugins to be loaded from a URL
([`allowRemote: info.type !== 'executable'`](https://github.com/jupyter-book/mystmd/blob/main/packages/myst-cli/src/config.ts)),
which is why installation copies a file today. The MyST-facing half of the plugin —
directives, transform, chained hashing, manifest I/O, and the `wolframscript` call — is
slated to be rewritten as `wolfram.mjs`, so `myst.yml` will need only a URL and nothing
copied. `wolfram.py` would then keep just the `--scaffold` authoring CLI.

## License

[MIT](LICENSE)
