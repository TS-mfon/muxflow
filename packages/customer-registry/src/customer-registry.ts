import {
  MuxFlowError,
  type Customer,
  type CustomerWithDestination,
  type DepositDestination,
} from "@muxflow/core";
import {
  allocateMuxedId,
  allocateMuxedIdBlock,
  archiveCustomerRows,
  findCustomerByExternalId,
  findCustomerById,
  getDestinationByMuxedId,
  getDestinationForCustomer,
  insertCustomer,
  insertDepositDestination,
  isUniqueViolation,
  listCustomers as listCustomerRows,
  mapCustomer,
  mapCustomerWithDestination,
  mapDepositDestination,
  runIdempotent,
  setCustomerStatus,
  setDestinationStatus,
  type CustomerRow,
  type Database,
  type DepositDestinationRow,
} from "@muxflow/database";
import { AddressFactory } from "@muxflow/address-factory";
import { assertRuntimeMatches, type RuntimeConfig } from "./runtime.js";

export interface CustomerRegistryOptions {
  database: Database;
  runtime: RuntimeConfig;
}

export interface CreateCustomerInput {
  externalId: string;
  networkId?: string;
  contractId?: string;
  idempotencyKey?: string | null;
}

export interface ListCustomersInput {
  limit?: number;
  cursor?: string | null;
}

export interface CustomerListPage {
  items: CustomerWithDestination[];
  nextCursor: string | null;
}

const CREATE_CUSTOMER_SCOPE = "customers.create";

function assertExternalId(externalId: string): string {
  if (
    typeof externalId !== "string" ||
    externalId.length < 1 ||
    externalId.length > 255 ||
    externalId.trim().length === 0
  ) {
    throw new MuxFlowError(
      "INVALID_INPUT",
      "externalId must be a non-empty string of at most 255 characters",
      { details: { externalId } },
    );
  }
  return externalId;
}

function combineCustomerDestination(
  customer: CustomerRow,
  destination: DepositDestinationRow,
): CustomerWithDestination {
  return mapCustomerWithDestination(customer, destination);
}

export class CustomerRegistry {
  private readonly database: Database;
  private readonly runtime: RuntimeConfig;

  constructor(options: CustomerRegistryOptions) {
    this.database = options.database;
    this.runtime = options.runtime;
  }

  get tenantId(): string {
    return this.runtime.tenantId;
  }

  async createCustomer(input: CreateCustomerInput): Promise<CustomerWithDestination> {
    const externalId = assertExternalId(input.externalId);
    const { networkId, contractId } = assertRuntimeMatches(this.runtime, input);
    const factory = new AddressFactory({ networkId, contractId });

    const execute = async (): Promise<CustomerWithDestination> =>
      runIdempotent(this.database, {
        tenantId: this.runtime.tenantId,
        scope: CREATE_CUSTOMER_SCOPE,
        key: input.idempotencyKey,
        request: { externalId, networkId, contractId },
        handler: async (client) => {
          const existing = await findCustomerByExternalId(
            client,
            this.runtime.tenantId,
            externalId,
          );
          if (existing) {
            const existingDestination = await getDestinationForCustomer(client, {
              tenantId: this.runtime.tenantId,
              customerId: existing.id,
              networkId,
              contractId,
            });
            if (existingDestination) {
              return {
                value: combineCustomerDestination(existing, existingDestination),
                status: 200,
                resourceId: existing.id,
              };
            }
            const anyDestination = await getDestinationForCustomer(client, {
              tenantId: this.runtime.tenantId,
              customerId: existing.id,
            });
            if (anyDestination) {
              throw new MuxFlowError(
                "DUPLICATE_CUSTOMER",
                "externalId is already registered for a different destination namespace",
                {
                  details: {
                    externalId,
                    existingCustomerId: existing.id,
                    existingNetworkId: anyDestination.network_id,
                    existingContractId: anyDestination.contract_id,
                  },
                },
              );
            }

            const allocated = await allocateMuxedId(client, networkId, contractId);
            const generated = factory.generate(allocated);
            const destination = await insertDepositDestination(client, {
              tenantId: this.runtime.tenantId,
              customerId: existing.id,
              networkId,
              contractId,
              muxedId: allocated,
              depositAddress: generated.depositAddress,
            });
            return {
              value: combineCustomerDestination(existing, destination),
              status: 200,
              resourceId: existing.id,
            };
          }

          const allocated = await allocateMuxedId(client, networkId, contractId);
          const generated = factory.generate(allocated);
          const customer = await insertCustomer(client, {
            tenantId: this.runtime.tenantId,
            externalId,
          });
          const destination = await insertDepositDestination(client, {
            tenantId: this.runtime.tenantId,
            customerId: customer.id,
            networkId,
            contractId,
            muxedId: allocated,
            depositAddress: generated.depositAddress,
          });
          return {
            value: combineCustomerDestination(customer, destination),
            status: 201,
            resourceId: customer.id,
          };
        },
      });

    try {
      return await execute();
    } catch (error) {
      if (isUniqueViolation(error, "customers_tenant_id_external_id_key")) {
        const existing = await findCustomerByExternalId(
          this.database,
          this.runtime.tenantId,
          externalId,
        );
        if (existing) {
          const destination = await getDestinationForCustomer(this.database, {
            tenantId: this.runtime.tenantId,
            customerId: existing.id,
            networkId,
            contractId,
          });
          if (destination) {
            return combineCustomerDestination(existing, destination);
          }
        }
      }
      if (
        isUniqueViolation(error, "deposit_destinations_network_id_contract_id_muxed_id_key") ||
        isUniqueViolation(error, "deposit_destinations_deposit_address_key")
      ) {
        throw new MuxFlowError(
          "ID_REUSE_FORBIDDEN",
          "allocated muxed ID collides with an existing destination; refusing to reuse an ID",
          { cause: error, details: { networkId, contractId, externalId } },
        );
      }
      if (isUniqueViolation(error, "deposit_destinations_customer_id_network_id_contract_id_key")) {
        const existing = await findCustomerByExternalId(
          this.database,
          this.runtime.tenantId,
          externalId,
        );
        if (existing) {
          const destination = await getDestinationForCustomer(this.database, {
            tenantId: this.runtime.tenantId,
            customerId: existing.id,
            networkId,
            contractId,
          });
          if (destination) {
            return combineCustomerDestination(existing, destination);
          }
        }
      }
      throw error;
    }
  }

  async createCustomersBatch(input: {
    externalIds: string[];
    networkId?: string;
    contractId?: string;
  }): Promise<CustomerWithDestination[]> {
    const { networkId, contractId } = assertRuntimeMatches(this.runtime, input);
    const factory = new AddressFactory({ networkId, contractId });
    const uniqueExternalIds: string[] = [];
    const seen = new Set<string>();
    for (const externalId of input.externalIds) {
      const valid = assertExternalId(externalId);
      if (!seen.has(valid)) {
        seen.add(valid);
        uniqueExternalIds.push(valid);
      }
    }
    if (uniqueExternalIds.length === 0) return [];

    try {
      return await this.database.transaction(async (client) => {
        await client.query(
          `INSERT INTO customers (tenant_id, external_id)
           SELECT $1, external_id
           FROM unnest($2::text[]) AS external_id
           ON CONFLICT (tenant_id, external_id) DO NOTHING`,
          [this.runtime.tenantId, uniqueExternalIds],
        );

        const customerResult = await client.query<CustomerRow>(
          `SELECT * FROM customers
           WHERE tenant_id = $1 AND external_id = ANY($2::text[])`,
          [this.runtime.tenantId, uniqueExternalIds],
        );
        const customersByExternalId = new Map(
          customerResult.rows.map((row) => [row.external_id, row]),
        );

        const customerIds = customerResult.rows.map((row) => row.id);
        const existingDestinationResult = await client.query<DepositDestinationRow>(
          `SELECT * FROM deposit_destinations
           WHERE tenant_id = $1 AND network_id = $2 AND contract_id = $3
             AND customer_id = ANY($4::uuid[])`,
          [this.runtime.tenantId, networkId, contractId, customerIds],
        );
        const destinationsByCustomerId = new Map(
          existingDestinationResult.rows.map((row) => [row.customer_id, row]),
        );

        const customersNeedingDestination = customerResult.rows.filter(
          (row) => !destinationsByCustomerId.has(row.id),
        );

        if (customersNeedingDestination.length > 0) {
          const firstId = await allocateMuxedIdBlock(
            client,
            networkId,
            contractId,
            customersNeedingDestination.length,
          );
          const generated = customersNeedingDestination.map((_, index) =>
            factory.generate(firstId + BigInt(index)),
          );
          const destinationResult = await client.query<DepositDestinationRow>(
            `INSERT INTO deposit_destinations (
               tenant_id, customer_id, network_id, contract_id, muxed_id, deposit_address
             )
             SELECT $1, input.customer_id, $2, $3, input.muxed_id::numeric, input.deposit_address
             FROM unnest($4::uuid[], $5::text[], $6::text[])
               AS input(customer_id, muxed_id, deposit_address)
             RETURNING *`,
            [
              this.runtime.tenantId,
              networkId,
              contractId,
              customersNeedingDestination.map((row) => row.id),
              generated.map((item) => item.muxedIdDecimal),
              generated.map((item) => item.depositAddress),
            ],
          );
          for (const destination of destinationResult.rows) {
            destinationsByCustomerId.set(destination.customer_id, destination);
          }
        }

        const output: CustomerWithDestination[] = [];
        for (const externalId of uniqueExternalIds) {
          const customer = customersByExternalId.get(externalId);
          const destination = customer ? destinationsByCustomerId.get(customer.id) : undefined;
          if (!customer || !destination) {
            throw new MuxFlowError(
              "DATABASE_ERROR",
              `customer batch creation did not produce a destination for ${externalId}`,
            );
          }
          output.push(combineCustomerDestination(customer, destination));
        }
        return output;
      });
    } catch (error) {
      if (isUniqueViolation(error, "deposit_destinations_network_id_contract_id_muxed_id_key")) {
        throw new MuxFlowError(
          "ID_REUSE_FORBIDDEN",
          "batch allocation collided with an existing destination; refusing to reuse an ID",
          { cause: error },
        );
      }
      throw error;
    }
  }

  async getCustomer(customerId: string): Promise<Customer> {
    const row = await findCustomerById(this.database, this.runtime.tenantId, customerId);
    if (!row) {
      throw new MuxFlowError("CUSTOMER_NOT_FOUND", `customer ${customerId} was not found`);
    }
    return mapCustomer(row);
  }

  async getCustomerWithDestination(customerId: string): Promise<CustomerWithDestination> {
    const row = await findCustomerById(this.database, this.runtime.tenantId, customerId);
    if (!row) {
      throw new MuxFlowError("CUSTOMER_NOT_FOUND", `customer ${customerId} was not found`);
    }
    const destination = await getDestinationForCustomer(this.database, {
      tenantId: this.runtime.tenantId,
      customerId,
    });
    if (!destination) {
      throw new MuxFlowError(
        "DEPOSIT_DESTINATION_NOT_FOUND",
        `customer ${customerId} has no deposit destination`,
      );
    }
    return combineCustomerDestination(row, destination);
  }

  async getCustomerByExternalId(externalId: string): Promise<CustomerWithDestination | null> {
    const row = await findCustomerByExternalId(this.database, this.runtime.tenantId, externalId);
    if (!row) return null;
    const destination = await getDestinationForCustomer(this.database, {
      tenantId: this.runtime.tenantId,
      customerId: row.id,
    });
    if (!destination) return null;
    return combineCustomerDestination(row, destination);
  }

  async getDepositAddress(customerId: string): Promise<DepositDestination> {
    const row = await findCustomerById(this.database, this.runtime.tenantId, customerId);
    if (!row) {
      throw new MuxFlowError("CUSTOMER_NOT_FOUND", `customer ${customerId} was not found`);
    }
    const destination = await getDestinationForCustomer(this.database, {
      tenantId: this.runtime.tenantId,
      customerId,
    });
    if (!destination) {
      throw new MuxFlowError(
        "DEPOSIT_DESTINATION_NOT_FOUND",
        `customer ${customerId} has no deposit destination`,
      );
    }
    return mapDepositDestination(destination);
  }

  async listCustomers(input: ListCustomersInput = {}): Promise<CustomerListPage> {
    const page = await listCustomerRows(this.database, {
      tenantId: this.runtime.tenantId,
      limit: input.limit ?? 100,
      cursor: input.cursor ?? null,
    });
    const destinationsByCustomerId = new Map(
      page.destinations.map((destination) => [destination.customer_id, destination]),
    );
    const items: CustomerWithDestination[] = [];
    for (const customer of page.customers) {
      const destination = destinationsByCustomerId.get(customer.id);
      if (destination) {
        items.push(combineCustomerDestination(customer, destination));
      }
    }
    return { items, nextCursor: page.nextCursor };
  }

  async archiveCustomer(customerId: string): Promise<CustomerWithDestination> {
    return this.database.transaction(async (client) => {
      const result = await archiveCustomerRows(client, this.runtime.tenantId, customerId);
      if (!result || !result.customer) {
        throw new MuxFlowError("CUSTOMER_NOT_FOUND", `customer ${customerId} was not found`);
      }
      const destination = result.destinations[0];
      if (!destination) {
        throw new MuxFlowError(
          "DEPOSIT_DESTINATION_NOT_FOUND",
          `customer ${customerId} has no deposit destination`,
        );
      }
      return combineCustomerDestination(result.customer, destination);
    });
  }

  async suspendCustomer(customerId: string): Promise<CustomerWithDestination> {
    return this.database.transaction(async (client) => {
      const customer = await setCustomerStatus(
        client,
        this.runtime.tenantId,
        customerId,
        "suspended",
      );
      if (!customer) {
        throw new MuxFlowError("CUSTOMER_NOT_FOUND", `customer ${customerId} was not found`);
      }
      const destinations = await setDestinationStatus(
        client,
        this.runtime.tenantId,
        customerId,
        "suspended",
      );
      const destination = destinations[0];
      if (!destination) {
        throw new MuxFlowError(
          "DEPOSIT_DESTINATION_NOT_FOUND",
          `customer ${customerId} has no deposit destination`,
        );
      }
      return combineCustomerDestination(customer, destination);
    });
  }

  async resolveDestination(
    networkId: string,
    contractId: string,
    muxedId: string | bigint,
  ): Promise<DepositDestination | null> {
    const row = await getDestinationByMuxedId(this.database, {
      tenantId: this.runtime.tenantId,
      networkId,
      contractId,
      muxedId,
    });
    return row ? mapDepositDestination(row) : null;
  }
}
