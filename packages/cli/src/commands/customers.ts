import { writeFile } from "node:fs/promises";
import { Command } from "commander";
import { MuxFlowError, type CustomerWithDestination } from "@muxflow/core";
import { CustomerRegistry } from "@muxflow/customer-registry";
import { decodeMuxedContractAddress } from "@muxflow/stellar";
import {
  openRuntime,
  paymentEngineFromRuntime,
  printJson,
  printTable,
  webhookServiceFromEnv,
} from "../context.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

async function withRegistry<T>(
  callback: (registry: CustomerRegistry) => Promise<T>,
): Promise<T> {
  const { database, runtime } = await openRuntime();
  try {
    const registry = new CustomerRegistry({ database, runtime });
    return await callback(registry);
  } finally {
    await database.close();
  }
}

function printCustomer(customer: CustomerWithDestination): void {
  printTable(
    ["id", "external_id", "status", "network", "contract", "muxed_id", "deposit_address"],
    [
      [
        customer.id,
        customer.externalId,
        customer.status,
        customer.destination.networkId,
        customer.destination.contractId,
        customer.destination.muxedId,
        customer.destination.depositAddress,
      ],
    ],
  );
}

export function registerCustomerCommands(program: Command): void {
  const customer = program.command("customer").description("Manage MUXFLOW customers and deposit addresses");

  customer
    .command("create <externalId>")
    .description("Create a customer and allocate a unique W address")
    .option("--idempotency-key <key>", "idempotency key for safe retries")
    .option("--json", "print JSON")
    .action(async (externalId: string, options: { idempotencyKey?: string; json?: boolean }) => {
      const result = await withRegistry((registry) =>
        registry.createCustomer({ externalId, idempotencyKey: options.idempotencyKey }),
      );
      if (options.json) printJson(result);
      else printCustomer(result);
    });

  customer
    .command("list")
    .description("List customers with cursor pagination")
    .option("--limit <n>", "page size", (value) => Number(value), 100)
    .option("--cursor <cursor>", "pagination cursor")
    .option("--json", "print JSON")
    .action(async (options: { limit: number; cursor?: string; json?: boolean }) => {
      const page = await withRegistry((registry) =>
        registry.listCustomers({ limit: options.limit, cursor: options.cursor }),
      );
      if (options.json) {
        printJson(page);
        return;
      }
      printTable(
        ["id", "external_id", "status", "muxed_id", "deposit_address"],
        page.items.map((item) => [
          item.id,
          item.externalId,
          item.status,
          item.destination.muxedId,
          item.destination.depositAddress,
        ]),
      );
      if (page.nextCursor) process.stdout.write(`nextCursor: ${page.nextCursor}\n`);
    });

  customer
    .command("show <identifier>")
    .description("Show a customer by internal UUID or external ID")
    .option("--json", "print JSON")
    .action(async (identifier: string, options: { json?: boolean }) => {
      const result = await withRegistry(async (registry) => {
        if (UUID_RE.test(identifier)) {
          try {
            return await registry.getCustomerWithDestination(identifier);
          } catch (error) {
            if (!(error instanceof MuxFlowError) || error.code !== "CUSTOMER_NOT_FOUND") {
              throw error;
            }
          }
        }
        const byExternalId = await registry.getCustomerByExternalId(identifier);
        if (!byExternalId) {
          throw new MuxFlowError("CUSTOMER_NOT_FOUND", `customer ${identifier} was not found`);
        }
        return byExternalId;
      });
      if (options.json) printJson(result);
      else printCustomer(result);
    });

  customer
    .command("archive <customerId>")
    .description("Archive a customer while permanently reserving its destination")
    .option("--json", "print JSON")
    .action(async (customerId: string, options: { json?: boolean }) => {
      const result = await withRegistry((registry) => registry.archiveCustomer(customerId));
      if (options.json) printJson(result);
      else printCustomer(result);
    });

  customer
    .command("export")
    .description("Export all customers and deposit destinations as JSON")
    .option("--out <file>", "output file")
    .option("--limit <n>", "page size", (value) => Number(value), 500)
    .action(async (options: { out?: string; limit: number }) => {
      const items = await withRegistry(async (registry) => {
        const all: CustomerWithDestination[] = [];
        let cursor: string | null = null;
        do {
          const page = await registry.listCustomers({ limit: options.limit, cursor });
          all.push(...page.items);
          cursor = page.nextCursor;
        } while (cursor);
        return all;
      });
      const payload = JSON.stringify({ exportedAt: new Date().toISOString(), customers: items }, null, 2);
      if (options.out) {
        await writeFile(options.out, `${payload}\n`, "utf8");
        process.stdout.write(`exported ${items.length} customers to ${options.out}\n`);
      } else {
        process.stdout.write(`${payload}\n`);
      }
    });

  customer
    .command("decode <address>")
    .description("Decode a W address into its base contract and uint64 ID")
    .option("--json", "print JSON")
    .action((address: string, options: { json?: boolean }) => {
      const decoded = decodeMuxedContractAddress(address);
      if (options.json) printJson(decoded);
      else {
        printTable(
          ["deposit_address", "contract_id", "muxed_id"],
          [[decoded.depositAddress, decoded.contractId, decoded.muxedIdDecimal]],
        );
      }
    });

  const payments = program.command("payments").description("Inspect attributed payments");
  payments
    .command("list")
    .description("List payments")
    .option("--customer <customerId>", "filter by internal customer ID")
    .option("--status <status>", "filter by payment status")
    .option("--attribution <status>", "filter by attribution status")
    .option("--limit <n>", "page size", (value) => Number(value), 100)
    .option("--cursor <cursor>", "pagination cursor")
    .option("--json", "print JSON")
    .action(
      async (options: {
        customer?: string;
        status?: string;
        attribution?: string;
        limit: number;
        cursor?: string;
        json?: boolean;
      }) => {
        const { database, env, runtime } = await openRuntime();
        try {
          const engine = paymentEngineFromRuntime(
            database,
            runtime,
            webhookServiceFromEnv(database, env),
          );
          const page = await engine.listPayments({
            customerId: options.customer,
            paymentStatus: options.status as never,
            attributionStatus: options.attribution as never,
            limit: options.limit,
            cursor: options.cursor,
          });
          if (options.json) {
            printJson(page);
            return;
          }
          printTable(
            ["id", "customer", "muxed_id", "amount", "asset", "payment", "attribution", "accounting", "webhook"],
            page.items.map((item) => [
              item.id,
              item.customerId,
              item.muxedId,
              `${item.amount} ${runtime.asset.code}`,
              item.assetContractId,
              item.paymentStatus,
              item.attributionStatus,
              item.accountingStatus,
              item.webhookStatus,
            ]),
          );
          if (page.nextCursor) process.stdout.write(`nextCursor: ${page.nextCursor}\n`);
        } finally {
          await database.close();
        }
      },
    );

  payments
    .command("show <paymentId>")
    .description("Show one payment")
    .option("--json", "print JSON")
    .action(async (paymentId: string, options: { json?: boolean }) => {
      const { database, env, runtime } = await openRuntime();
      try {
        const engine = paymentEngineFromRuntime(
          database,
          runtime,
          webhookServiceFromEnv(database, env),
        );
        const payment = await engine.getPayment(paymentId);
        if (!payment) {
          throw new MuxFlowError("PAYMENT_NOT_FOUND", `payment ${paymentId} was not found`);
        }
        if (options.json) {
          printJson(payment);
          return;
        }
        printTable(
          ["field", "value"],
          [
            ["id", payment.id],
            ["customerId", payment.customerId],
            ["muxedId", payment.muxedId],
            ["amount", `${payment.amount} ${runtime.asset.code}`],
            ["amountRaw", payment.amountRaw],
            ["paymentStatus", payment.paymentStatus],
            ["attributionStatus", payment.attributionStatus],
            ["accountingStatus", payment.accountingStatus],
            ["webhookStatus", payment.webhookStatus],
            ["transactionHash", payment.transactionHash],
            ["ledger", payment.ledger],
            ["eventId", payment.eventId],
          ],
        );
      } finally {
        await database.close();
      }
    });
}
