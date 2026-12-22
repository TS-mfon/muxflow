import type { DepositDestination } from "@muxflow/core";
import {
  getDestinationByMuxedId,
  mapDepositDestination,
  type Queryable,
} from "@muxflow/database";

export interface AttributionInput {
  tenantId: string;
  networkId: string;
  contractId: string;
  muxedId: string | bigint;
}

export interface AttributionDecision {
  status: "attributed" | "unmatched" | "rejected";
  customerId: string | null;
  destination: DepositDestination | null;
  reason: string | null;
  details?: Record<string, unknown>;
}

export class AttributionEngine {
  constructor(private readonly db: Queryable) {}

  async attribute(input: AttributionInput): Promise<AttributionDecision> {
    const destinationRow = await getDestinationByMuxedId(this.db, {
      tenantId: input.tenantId,
      networkId: input.networkId,
      contractId: input.contractId,
      muxedId: input.muxedId,
    });

    if (!destinationRow) {
      return {
        status: "unmatched",
        customerId: null,
        destination: null,
        reason: "UNKNOWN_MUXED_ID",
        details: {
          networkId: input.networkId,
          contractId: input.contractId,
          muxedId: String(input.muxedId),
        },
      };
    }

    const destination = mapDepositDestination(destinationRow);
    return {
      status: "attributed",
      customerId: destination.customerId,
      destination,
      reason: null,
    };
  }
}
