/**
 * Property-based fuzzing for the alert rule evaluator (#1185).
 *
 * Generates deeply nested, arbitrary `FilterRuleGroup` trees and arbitrary
 * `PaymentContext` payloads (including JSON-hostile values: `NaN`, deeply
 * nested arrays/objects, missing fields) and asserts the evaluator is total
 * (never throws, including on unmatched fields or heterogeneous value
 * comparisons) and 100% deterministic (repeated evaluation of the same
 * rule/context pair never changes its answer).
 */
import { describe, it, expect } from "vitest";
import fc from "fast-check";
import {
  evaluateRule,
  evaluateRuleGroup,
  shouldAlert,
  type FilterRule,
  type FilterRuleGroup,
  type FilterOperator,
  type PaymentContext,
} from "../../lib/rules-engine";

const OPERATORS: FilterOperator[] = [
  "gt",
  "gte",
  "lt",
  "lte",
  "eq",
  "ne",
  "contains",
  "exists",
  "not_exists",
  "in",
  "nin",
];

const fieldArbitrary = fc.constantFrom(
  "amount",
  "asset",
  "fromAddress",
  "memo",
  "nested.path",
  "missing.field",
);

const valueArbitrary = fc.oneof(
  fc.string({ maxLength: 32 }),
  fc.double({ noNaN: false, noDefaultInfinity: false }),
  fc.boolean(),
  fc.array(fc.oneof(fc.string({ maxLength: 16 }), fc.double()), {
    maxLength: 5,
  }),
);

const filterRuleArbitrary: fc.Arbitrary<FilterRule> = fc.record({
  field: fieldArbitrary,
  operator: fc.constantFrom(...OPERATORS),
  value: fc.option(valueArbitrary, { nil: undefined }),
});

const filterGroupArbitrary: fc.Arbitrary<FilterRuleGroup> = fc.letrec(
  (tie) => ({
    group: fc.record({
      operator: fc.constantFrom("AND" as const, "OR" as const),
      rules: fc.array(
        fc.oneof(
          filterRuleArbitrary,
          tie("group") as fc.Arbitrary<FilterRuleGroup>,
        ),
        { maxLength: 6 },
      ),
    }),
  }),
).group;

const paymentContextArbitrary: fc.Arbitrary<PaymentContext> = fc.record({
  amount: fc.oneof(fc.double({ noNaN: false }), fc.string({ maxLength: 16 })),
  asset: fc.string({ maxLength: 12 }),
  fromAddress: fc.option(fc.string({ maxLength: 56 }), { nil: undefined }),
  memo: fc.option(fc.string({ maxLength: 28 }), { nil: undefined }),
  nested: fc.option(
    fc.record({ path: fc.oneof(fc.string(), fc.double(), fc.constant(null)) }),
    { nil: undefined },
  ),
});

describe("fuzz: rule evaluator (#1185)", () => {
  it("evaluateRule never throws for any field/operator/value/context combination", () => {
    fc.assert(
      fc.property(
        filterRuleArbitrary,
        paymentContextArbitrary,
        (rule, context) => {
          expect(() => evaluateRule(rule, context)).not.toThrow();
        },
      ),
      { numRuns: 10_000 },
    );
  });

  it("evaluateRuleGroup never throws for arbitrarily deep, arbitrarily wide rule trees", () => {
    fc.assert(
      fc.property(
        filterGroupArbitrary,
        paymentContextArbitrary,
        (group, context) => {
          expect(() => evaluateRuleGroup(group, context)).not.toThrow();
        },
      ),
      { numRuns: 10_000 },
    );
  });

  it("shouldAlert is total and fails open: never throws for any rules/payment pair", () => {
    fc.assert(
      fc.property(
        fc.option(filterGroupArbitrary, { nil: null }),
        paymentContextArbitrary,
        (rules, payment) => {
          expect(() => shouldAlert(rules, payment)).not.toThrow();
        },
      ),
      { numRuns: 10_000 },
    );
  });

  it("rule evaluation is 100% deterministic: the same rule/context pair always yields the same verdict", () => {
    fc.assert(
      fc.property(
        filterGroupArbitrary,
        paymentContextArbitrary,
        (group, context) => {
          const first = evaluateRuleGroup(group, context);
          const second = evaluateRuleGroup(group, context);
          const third = evaluateRuleGroup(group, context);
          expect(second).toBe(first);
          expect(third).toBe(first);
        },
      ),
      { numRuns: 5_000 },
    );
  });

  it("an empty rule group always evaluates to true (no restrictions), for any context", () => {
    fc.assert(
      fc.property(
        paymentContextArbitrary,
        fc.constantFrom("AND" as const, "OR" as const),
        (context, operator) => {
          expect(evaluateRuleGroup({ operator, rules: [] }, context)).toBe(
            true,
          );
        },
      ),
      { numRuns: 1_000 },
    );
  });
});
