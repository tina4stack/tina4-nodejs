/*
Copyright (c) 2026 Code Infinity
SPDX-License-Identifier: MPL-2.0
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
*/

/**
 * The shapes of shapes_contract.json, declared with the real API: `static
 * fields` in the ORM's own form, ShapeField and ListField for nested shapes and
 * lists. A helper, not a suite: test/shapesContract.test.ts reads them, and the
 * app it boots (test/_shapesContractApp.ts) serves them on routes.
 */
import { ListField, Shape, ShapeField } from "../packages/core/src/shapes/index.ts";

export class LineIn extends Shape {
  static fields = {
    product: { type: "string", required: true },
    quantity: { type: "integer", required: true, min: 1 },
    price: { type: "number", min: 0 },
    gift: { type: "boolean", default: false },
  };
}

export class AddressIn extends Shape {
  static fields = {
    street: { type: "string", required: true },
    city: { type: "string", required: true },
  };
}

export class OrderIn extends Shape {
  static fields = {
    customer: { type: "string", required: true, maxLength: 80 },
    placed: { type: "datetime" },
    lines: new ListField(LineIn, { required: true }),
    tags: new ListField({ type: "string" }, { default: [] }),
    address: new ShapeField(AddressIn),
    note: { type: "string" },
    priority: { type: "integer", default: 3, choices: [1, 2, 3, 4, 5] },
  };
}

export class StrictIn extends Shape {
  static refuseUnknown = true;
  static fields = {
    name: { type: "string", required: true },
    address: new ShapeField(AddressIn),
  };
}

export class RulesIn extends Shape {
  static fields = {
    code: { type: "string", minLength: 3, maxLength: 5, pattern: "^[A-Z]+$" },
    size: { type: "integer", min: 1, max: 10 },
    colour: { type: "string", choices: ["red", "green"] },
  };
}

export class CharsIn extends Shape {
  static fields = { word: { type: "string", maxLength: 4 } };
}

export class PatternIn extends Shape {
  static fields = { code: { type: "string", pattern: "AB|CD" } };
}

export class DeepIn extends Shape {
  static fields = { name: { type: "string" } };
}

export class FormIn extends Shape {
  static fields = {
    count: { type: "integer" },
    price: { type: "number" },
    due: { type: "datetime" },
    size: { type: "integer", default: 3 },
    label: { type: "string" },
  };
}

export class FormRequiredIn extends Shape {
  static fields = {
    count: { type: "integer", required: true },
    price: { type: "number", required: true },
    due: { type: "datetime", required: true },
  };
}

export class ValueWhole extends Shape {
  static fields = { value: { type: "integer" } };
}

export class ValueNumber extends Shape {
  static fields = { value: { type: "number" } };
}

export class ValueYesNo extends Shape {
  static fields = { value: { type: "boolean" } };
}

export class ValueDate extends Shape {
  static fields = { value: { type: "datetime" } };
}

export class ValueText extends Shape {
  static fields = { value: { type: "string" } };
}

export const SHAPES: Record<string, typeof Shape> = {
  LineIn, AddressIn, OrderIn, StrictIn, RulesIn, CharsIn, PatternIn, DeepIn, FormIn, FormRequiredIn,
  ValueWhole, ValueNumber, ValueYesNo, ValueDate, ValueText,
};
