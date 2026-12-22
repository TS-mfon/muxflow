import { runLocalSimulation } from "@muxflow/simulator";
import {
  MilestoneVerifier,
  assert,
  defaultAdminDatabaseUrl,
  ensureTestEnvironment,
} from "./lib/verification.js";

ensureTestEnvironment();

async function main(): Promise<void> {
  const verifier = new MilestoneVerifier("M3", "Attribution, accounting and reconciliation");
  const suite = await verifier.runTests([
    "packages/core/test/money.test.ts",
    "packages/core/test/payment-state.test.ts",
    "packages/core/test/uint64.test.ts",
    "tests/integration/payment-engine.test.ts",
    "tests/integration/reconciliation.test.ts",
    "tests/adversarial/financial-invariants.test.ts",
    "tests/load/event-load.test.ts",
  ]);
  const suitePassed = suite.success && suite.failedTests === 0;
  const hasTitle = (text: string): boolean => suite.testTitles.some((title) => title.includes(text));
  const simulation = await runLocalSimulation({
    customers: 100,
    adminDatabaseUrl: defaultAdminDatabaseUrl(),
  });
  const simulationPassed =
    simulation.status === "PASS" &&
    simulation.assertions.failed === 0 &&
    simulation.customers.created === 100 &&
    simulation.customers.unique_ids === 100 &&
    simulation.customers.unique_addresses === 100;

  await verifier.check(
    "A3.1/A3.2",
    "Payments to customer 001 and customer 002 are attributed to the exact customer with one ledger credit",
    () => {
      assert(suitePassed, "payment engine or invariant test suite failed");
      assert(simulationPassed, "100-customer simulation oracle failed");
      assert(hasTitle("attributes payments to the exact customer"), "exact attribution test missing");
      assert(simulation.payments.valid_attributed === 300, "not all 300 payments were attributed");
    },
  );

  await verifier.check(
    "A3.3",
    "Payments to unknown muxed IDs remain unmatched with no customer credit",
    () => {
      assert(suitePassed, "payment engine test suite failed");
      assert(hasTitle("leaves unknown muxed IDs unmatched"), "unknown-ID test missing");
      assert(simulation.payments.unmatched === 10, "expected 10 unmatched payments");
    },
  );

  await verifier.check(
    "A3.4/A3.19",
    "Repeated event delivery and replay never create a second payment or ledger credit",
    () => {
      assert(suitePassed, "payment engine or load test suite failed");
      assert(hasTitle("ignores duplicate event delivery"), "duplicate-event test missing");
      assert(hasTitle("processes 10,000 repeated deliveries"), "10k duplicate load test missing");
      assert(simulation.payments.duplicate_events === 30, "duplicate events were not counted");
      assert(simulation.payments.duplicate_credits === 0, "duplicate credits detected");
      assert(simulation.accounting.duplicate_ledger_entries === 0, "duplicate ledger entries detected");
    },
  );

  await verifier.check(
    "A3.5/A3.8",
    "Multiple payments produce separate records and exact per-customer aggregate totals",
    () => {
      assert(suitePassed, "payment engine or load test suite failed");
      assert(hasTitle("records multiple and partial payments exactly"), "multiple-payment test missing");
      assert(hasTitle("processes 10,000 shuffled events across 100 customers"), "shuffled aggregate test missing");
      assert(simulation.payments.valid_submitted === 300, "unexpected submitted payment count");
      assert(simulation.accounting.expected_credits === 300, "unexpected expected credit count");
      assert(simulation.accounting.actual_credits === 300, "unexpected actual credit count");
      assert(simulation.accounting.amount_mismatches === 0, "amount mismatches detected");
    },
  );

  await verifier.check(
    "A3.6",
    "Multiple transfer events in one transaction are processed independently",
    () => {
      assert(suitePassed, "payment engine test suite failed");
      assert(hasTitle("processes two transfer events in the same transaction"), "multi-transfer test missing");
    },
  );

  await verifier.check(
    "A3.7",
    "Partial payments record the exact received amount and never mark an invoice fully paid",
    () => {
      assert(suitePassed, "payment engine test suite failed");
      assert(hasTitle("records multiple and partial payments exactly"), "partial-payment test missing");
    },
  );

  await verifier.check(
    "A3.9/A3.10",
    "Incorrect assets and failed transactions never create a customer credit",
    () => {
      assert(suitePassed, "payment engine or invariant test suite failed");
      assert(hasTitle("rejects invalid or unsupported events"), "invalid-event test missing");
      assert(hasTitle("I3/I4/I5/I8"), "wrong-asset/failed-transaction invariant test missing");
      assert(simulation.payments.invalid_rejected === 30, "expected 30 invalid events rejected");
    },
  );

  await verifier.check(
    "A3.11",
    "The accounting ledger is append-only and confirmed payment amounts are immutable",
    () => {
      assert(suitePassed, "financial invariant test suite failed");
      assert(hasTitle("I6: confirmed payment amounts are immutable"), "immutability test missing");
      assert(hasTitle("I7/I10/I11/I14"), "ledger sourcing and total invariant test missing");
    },
  );

  await verifier.check(
    "A3.12",
    "Read-only reconciliation passes on a clean ledger and records a durable run",
    () => {
      assert(suitePassed, "reconciliation test suite failed");
      assert(hasTitle("passes on a clean ledger"), "clean reconciliation test missing");
      assert(simulation.reconciliation.passed, "simulation reconciliation failed");
      assert(simulation.reconciliation.unresolved_issues === 0, "simulation has unresolved issues");
    },
  );

  await verifier.check(
    "A3.13",
    "Reconciliation detects a payment with no ledger credit",
    () => {
      assert(suitePassed, "reconciliation test suite failed");
      assert(hasTitle("detects a missing ledger entry"), "missing-ledger test missing");
    },
  );

  await verifier.check(
    "A3.14",
    "Reconciliation detects an amount mismatch between payment and ledger",
    () => {
      assert(suitePassed, "reconciliation test suite failed");
      assert(hasTitle("detects an amount mismatch"), "amount-mismatch test missing");
    },
  );

  await verifier.check(
    "A3.15",
    "Reconciliation detects attribution integrity errors",
    () => {
      assert(suitePassed, "reconciliation test suite failed");
      assert(hasTitle("detects an attribution integrity error"), "attribution-integrity test missing");
    },
  );

  await verifier.check(
    "A3.16",
    "Unmatched payments and rejected events are reported as informational findings",
    () => {
      assert(suitePassed, "reconciliation test suite failed");
      assert(hasTitle("reports unmatched payments as informational"), "unmatched reporting test missing");
      assert(hasTitle("reports rejected events as informational"), "rejected-event reporting test missing");
    },
  );

  await verifier.check(
    "A3.17",
    "Reconciliation detects undelivered webhooks and passes once delivery completes",
    () => {
      assert(suitePassed, "reconciliation test suite failed");
      assert(hasTitle("detects an undelivered webhook"), "undelivered-webhook test missing");
    },
  );

  await verifier.check(
    "A3.18",
    "Reconciliation detects checkpoint gaps and indexer lag",
    () => {
      assert(suitePassed, "reconciliation test suite failed");
      assert(hasTitle("detects a checkpoint gap and indexer lag"), "checkpoint-gap test missing");
    },
  );

  await verifier.check(
    "A3.19",
    "Reconciliation is read-only by default and never mutates financial history",
    () => {
      assert(suitePassed, "reconciliation test suite failed");
      assert(hasTitle("is read-only by default"), "read-only reconciliation test missing");
    },
  );

  await verifier.check(
    "I1-I15",
    "All fifteen financial integrity invariants are enforced and tested",
    () => {
      assert(suitePassed, "financial invariant test suite failed");
      for (const marker of [
        "I1/I13",
        "I2/I9",
        "I3/I4/I5/I8",
        "I6",
        "I7/I10/I11/I14",
        "I15",
        "allows only forward payment transitions",
        "keeps attribution and accounting transitions separate",
        "accepts the full unsigned 64-bit range",
      ]) {
        assert(hasTitle(marker), `invariant test missing: ${marker}`);
      }
    },
  );

  await verifier.finish({
    simulation: {
      scenario: simulation.scenario,
      status: simulation.status,
      customers: simulation.customers,
      payments: simulation.payments,
      accounting: simulation.accounting,
      reconciliation: simulation.reconciliation,
      webhooks: simulation.webhooks,
      assertions: simulation.assertions,
    },
    suite_files: [
      "packages/core/test/money.test.ts",
      "packages/core/test/payment-state.test.ts",
      "packages/core/test/uint64.test.ts",
      "tests/integration/payment-engine.test.ts",
      "tests/integration/reconciliation.test.ts",
      "tests/adversarial/financial-invariants.test.ts",
      "tests/load/event-load.test.ts",
    ],
  });
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
