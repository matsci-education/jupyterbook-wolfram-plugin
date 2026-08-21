---
title: MyST Wolfram plugin
---

Interactive Wolfram Language widgets in a [MyST](https://mystmd.org) book, rendered
client-side from the Wolfram Cloud. Readers need no Wolfram Engine — and neither do
co-authors or CI.

This site is the plugin's own demo: every widget below was produced by the plugin in
this repository, built with no Wolfram tooling installed.

## The two directives

`{wolfram}`
: A Wolfram Language cell. All cells on a page share one kernel session at deploy time
  and evaluate in document order, so later cells see earlier definitions. Tag the
  expression you want deployed with a full-line `(* #| deploy *)` or
  `(* #| label: my-widget *)` comment. See [](01.classical_mechanics.md).

`{wolfram-notebook}`
: Embed a whole notebook — a public Wolfram Cloud URL, or a `.nb` file in your repo.
  See [](02.notebook_embedding.md).

## Using it in your own book

MyST loads executable plugins from local files only, so copy `wolfram.py` into your
project and point `myst.yml` at it. The browser-side widget is *not* copied — the plugin
points MyST at its published URL. Full instructions are in the
[README](https://github.com/matsci-education/jupyterbook-wolfram-plugin#installation).
