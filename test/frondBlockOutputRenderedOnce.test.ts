/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * Block output in an {% extends %} template is rendered exactly once.
 *
 * renderWithBlocks used to splice each block's RENDERED output back into the
 * parent template's source and then tokenize and render the whole string a
 * second time (nested blocks a third time). Any context value printed inside a
 * {% block %} was therefore evaluated as template code: a display name of
 * {{7*7}} came out as 49 (server-side template injection). HTML autoescape does
 * not touch braces, so it never stopped it.
 *
 * Every case renders the same value through an inheritance shape and checks it
 * comes out literally, exactly as it does from a template with no extends.
 * Real engine, real template files, no mocks. Parity with the Python master's
 * tests/test_frond_block_output_rendered_once.py.
 * Run with: npx tsx test/frondBlockOutputRenderedOnce.test.ts
 */
import { Frond, FrondSyntaxError } from "../packages/frond/src/engine.ts";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

let passed = 0;
let failed = 0;

function assert(label: string, condition: boolean, detail = ""): void {
  if (condition) {
    passed++;
    console.log(`  \x1b[32mPASS\x1b[0m ${label}`);
  } else {
    failed++;
    console.log(`  \x1b[31mFAIL\x1b[0m ${label}${detail ? " -> " + detail : ""}`);
  }
}

function eq(label: string, fn: () => string | null, expected: string | null): void {
  let got: string | null;
  try {
    got = fn();
  } catch (e) {
    assert(label, false, `threw ${(e as Error).message}`);
    return;
  }
  assert(label, got === expected, JSON.stringify(got));
}

function throwsSyntax(label: string, fn: () => unknown): void {
  let ok = false;
  let detail = "did not throw";
  try {
    const out = fn();
    detail = `returned ${JSON.stringify(out)}`;
  } catch (e) {
    ok = e instanceof FrondSyntaxError;
    detail = `threw ${(e as Error).name}: ${(e as Error).message}`;
  }
  assert(label, ok, detail);
}

const PAYLOAD = "{{7*7}}";
const dir = mkdtempSync(join(tmpdir(), "frond-once-"));
const w = (name: string, src: string): void => writeFileSync(join(dir, name), src);
w("base.twig", "<p>{% block content %}{% endblock %}</p>");
w("base_default.twig", "<p>{% block content %}D{{ name }}{% endblock %}</p>");
w("base_nested.twig", "<b>{% block outer %}[{% block inner %}{% endblock %}]{% endblock %}</b>");
w("mid.twig", '{% extends "base.twig" %}{% block content %}M{% block sub %}{% endblock %}{% endblock %}');
w("inc.twig", "I{{ name }}");

function engine(): Frond {
  Frond.clearRegistry();
  return new Frond(dir);
}

function child(body: string, parent = "base.twig"): string {
  w("child.twig", `{% extends "${parent}" %}` + body);
  return engine().render("child.twig", { name: PAYLOAD, inner_ref: "{{ name }}", secret: "LEAKED" });
}

console.log("=== Frond block output rendered once ===\n");

eq("plain template prints the value literally (baseline)",
  () => engine().renderString("Hi {{ name }}", { name: PAYLOAD }), "Hi {{7*7}}");

for (const [body, expected] of [
  ["{% block content %}Hi {{ name }}{% endblock %}", "<p>Hi {{7*7}}</p>"],
  ["{% block content %}{{ name|raw }}{% endblock %}", "<p>{{7*7}}</p>"],
  ["{% block content %}{% autoescape false %}{{ name }}{% endautoescape %}{% endblock %}", "<p>{{7*7}}</p>"],
  ["{% block content %}{% set v = name %}{{ v }}{% endblock %}", "<p>{{7*7}}</p>"],
  ["{% block content %}{% for x in [name] %}{% if x %}{{ x }}{% endif %}{% endfor %}{% endblock %}", "<p>{{7*7}}</p>"],
  ['{% block content %}{% include "inc.twig" %}{% endblock %}', "<p>I{{7*7}}</p>"],
]) {
  eq(`block output is not evaluated again: ${body}`, () => child(body), expected);
}

eq("raw block inside a block stays raw",
  () => child("{% block content %}{% raw %}{{ secret }}{% endraw %}{% endblock %}"), "<p>{{ secret }}</p>");

for (const fn of ["parent", "super"]) {
  eq(`${fn}() output rendered once`,
    () => child(`{% block content %}C{{ ${fn}() }}{% endblock %}`, "base_default.twig"), "<p>CD{{7*7}}</p>");
}

eq("un-overridden parent default block rendered once", () => child("", "base_default.twig"), "<p>D{{7*7}}</p>");

// inner_ref is "{{ name }}": a second render turns it into {{7*7}}, a third into 49.
eq("nested inner block rendered once, not three times",
  () => child("{% block inner %}{{ inner_ref }}{% endblock %}", "base_nested.twig"), "<b>[{{ name }}]</b>");
eq("nested outer override rendered once",
  () => child("{% block outer %}{{ name }}{% endblock %}", "base_nested.twig"), "<b>{{7*7}}</b>");
eq("three-level inheritance rendered once",
  () => child("{% block sub %}{{ name }}{% endblock %}", "mid.twig"), "<p>M{{7*7}}</p>");
eq("renderString with extends rendered once",
  () => engine().renderString('{% extends "base.twig" %}{% block content %}{{ name }}{% endblock %}', { name: PAYLOAD }),
  "<p>{{7*7}}</p>");

w("probe.twig", '{% extends "base.twig" %}{% block content %}{{ probe }}{% endblock %}');
eq("a value cannot reach context objects",
  () => engine().render("probe.twig", { probe: "{{ secret_obj.token }}", secret_obj: { token: "LEAKED" } }),
  "<p>{{ secret_obj.token }}</p>");

w("layout.twig",
  "<title>{{ title }}</title>{% if show %}{% block nav %}N{% endblock %}{% endif %}" +
  "{% block body %}B{% block inner %}i{% endblock %}{% endblock %}" +
  "{%- block tail %} T {% endblock -%}|");
w("page.twig",
  '{% extends "layout.twig" %}{% block nav %}{{ parent() }}+{{ who }}{% endblock %}' +
  "{% block inner %}<{{ who|upper }}>{% endblock %}");
eq("inheritance features still work (lock-in)",
  () => engine().render("page.twig", { title: "Home", show: true, who: "ann" }),
  "<title>Home</title>N+annB<ANN> T |");

// {% live %} re-renders its region's SOURCE on every refresh, so a block in one
// goes in as its own source: the value prints as text on the first paint and on
// the refresh, which uses the fresh data.
for (const base of [
  '<main>{% live "feed" poll 5 %}{% block inner %}{% endblock %}{% endlive %}</main>',
  '<main>{% live\t"feed" poll 5 %}{% block inner %}{% endblock %}{% endlive %}</main>',
  '<main>{%- live\n"feed" poll 5 -%}{% block inner %}{% endblock %}{% endlive %}</main>',
  '<main>{% block c %}{% live "feed" poll 5 %}[{% block inner %}{% endblock %}]{% endlive %}{% endblock %}</main>',
  '{% live "feed" poll 5 %}{{% block inner %}{% endblock %}{% endlive %}',
  '{% live "feed" poll 5 %}{{ {% block inner %}{% endblock %}{% endlive %}',
  '{% live "feed" poll 5 %}[{% block inner %}{% endblock %}]',
]) {
  w("live_base.twig", base);
  w("live_child.twig", '{% extends "live_base.twig" %}{% block inner %}Hi {{ name }} }}{{ n }}{% endblock %}');
  const data = { name: "{{ secret }}", secret: "LEAKED" };
  const first = engine().render("live_child.twig", { ...data, n: 1 });
  assert(`a block inside a live region never leaks: ${JSON.stringify(base)}`, first.includes("Hi {{ secret }} }}1"), first);
  const again = String(Frond.renderLive("feed", { ...data, n: 2 }));
  assert(`  ...nor on the refresh: ${JSON.stringify(base)}`, again.includes("Hi {{ secret }} }}2"), again);
}

w("live_base.twig", '{% live "feed" poll 5 %}{% block c %}D{% endblock %}{% endlive %}');
w("live_child.twig", '{% extends "live_base.twig" %}{% block c %}{{ parent()|upper }}{% endblock %}');
{
  const e = engine();
  throwsSyntax("parent() in an expression inside a live region fails loud", () => e.render("live_child.twig", {}));
}

// The live region ends at the FIRST {% endlive %}, as handleLive reads it; a
// block after that is outside the region and renders.
w("live_base4.twig",
  "{% if false %}{% live 'a' poll 5 %}{% live 'b' poll 5 %}{% endlive %}{% endif %}{% block c %}{% endblock %}");
w("live_child4.twig", '{% extends "live_base4.twig" %}{% block c %}Hi {{ name }}{% endblock %}');
eq("block after a live region closed by its first endlive renders",
  () => engine().render("live_child4.twig", { name: PAYLOAD }), "Hi {{7*7}}");

w("live_base3.twig", '{% live "top" poll 5 %}T{{ n }}{% endlive %}|{% block c %}{% endblock %}');
w("live_child3.twig",
  '{% extends "live_base3.twig" %}' +
  '{% block c %}{% live "inner" poll 5 %}I{{ n }}{% endlive %}{{ name }}{% endblock %}');
{
  let out = "";
  try {
    out = engine().render("live_child3.twig", { n: 1, name: PAYLOAD });
  } catch (e) {
    out = `threw ${(e as Error).message}`;
  }
  assert("live region outside blocks still renders (lock-in)", out.includes(">T1</div>|"), out);
  assert("live region inside a block still renders, block output literal", out.includes(">I1</div>{{7*7}}"), out);
  assert("live region outside blocks still refreshes", Frond.renderLive("top", { n: 2 }) === "T2");
  assert("live region inside a block still refreshes", Frond.renderLive("inner", { n: 3 }) === "I3");
}

for (const base of [
  '<title>{{ "{% block title %}Def{% endblock %}"|upper }}</title>',
  '{% set t = "<{% block title %}{% endblock %}>" %}T={{ t }}',
]) {
  w("tag_base.twig", base);
  throwsSyntax(`block tag inside a tag fails loud: ${base}`,
    () => child("{% block title %}{{ name }}{% endblock %}", "tag_base.twig"));
}

w("nul_base.twig", "A\x00FROND_BLOCK_abcd_1\x00B{% block content %}{% endblock %}");
eq("placeholder-shaped text in the parent is left alone",
  () => child("{% block content %}{{ name }}{% endblock %}", "nul_base.twig"),
  "A\x00FROND_BLOCK_abcd_1\x00B{{7*7}}");

for (const [base, kids, expected] of [
  ["A {% block b %} X {% endblock %} {{- name }}|", "", "A  Xbob|"],
  ["{{ name -}} {% block b %} X {% endblock %}|", "", "bobX |"],
  ["{{ name -}} {% block b %}   {% endblock %} {{- name }}", "", "bobbob"],
  ["A {% block b %}{% endblock %} {{- name }}", "{% block b %} {{ name }} {% endblock %}", "A  bobbob"],
  ["{% if 1 %}a {% endif %}{% block b %}{% endblock %}{%- if 1 %} b{% endif %}", "", "a b"],
  ["{% for x in [1] %}a {% endfor %}{% block b %}{% endblock %}{%- for x in [1] %}b{% endfor %}", "", "ab"],
  ["x {% block b %}{% endblock %} {{- name }}", "", "xbob"],
  ["{{ name -}} {% block b %}{% endblock %} y", "", "boby"],
  // an empty {% raw %} is an (empty) text token of its own; {{- trims it, not
  // the value before it -- in the root and inside a block alike
  ["[{{ a }}{% raw %}{% endraw %}{{- name }}]{% block b %}{% endblock %}",
    "{% block b %}<{{ a }}{% raw %}{% endraw %}{{- name }}>{% endblock %}", "[x  bob]<x  bob>"],
]) {
  w("ws_base.twig", base);
  w("ws_child.twig", '{% extends "ws_base.twig" %}' + kids);
  eq(`whitespace control around block output unchanged: ${base}`,
    () => engine().render("ws_child.twig", { name: "bob", a: "x  " }), expected);
}

Frond.clearRegistry();
rmSync(dir, { recursive: true, force: true });
console.log(`\n=== Results: ${passed} passed, ${failed} failed ===`);
process.exit(failed > 0 ? 1 : 0);
