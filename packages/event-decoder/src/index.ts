import { MuxFlowError, type DecodedSacTransfer } from "@muxflow/core";
import {
  decodeSacTransferEvent,
  type SacEventDecodeContext,
  type SacTransferDecodeResult,
} from "@muxflow/stellar";
import { xdr, type Contract } from "@stellar/stellar-sdk";

export interface RpcEventLike {
  id: string;
  type?: string;
  ledger: number;
  ledgerClosedAt: string;
  transactionIndex: number;
  operationIndex: number;
  txHash: string;
  contractId?: string | Contract | null;
  topic?: Array<xdr.ScVal | string>;
  value?: xdr.ScVal | string;
  inSuccessfulContractCall?: boolean;
}

export interface SacEventDecoderConfig {
  tenantId: string;
  networkId: string;
  assetContractId: string;
  destinationContractId: string;
  expectedAsset: string;
}

export interface DecodedEventResult {
  status: SacTransferDecodeResult["status"];
  topicsXdr: string[];
  valueXdr: string;
  emittingContractId: string;
  payment?: DecodedSacTransfer;
  reason?: string;
  message?: string;
  details?: Record<string, unknown>;
}

function toXdrBase64(value: xdr.ScVal | string, field: string): string {
  if (typeof value === "string") {
    try {
      xdr.ScVal.fromXDR(value, "base64");
      return value;
    } catch (error) {
      throw new MuxFlowError("MALFORMED_EVENT", `${field} is not valid ScVal XDR`, {
        cause: error,
      });
    }
  }
  return value.toXDR("base64");
}

function emittingContractIdOf(event: RpcEventLike): string {
  if (!event.contractId) return "";
  if (typeof event.contractId === "string") return event.contractId;
  return event.contractId.contractId();
}

export class SacEventDecoder {
  readonly config: SacEventDecoderConfig;

  constructor(config: SacEventDecoderConfig) {
    this.config = config;
  }

  decode(event: RpcEventLike): DecodedEventResult {
    const emittingContractId = emittingContractIdOf(event);
    let topicsXdr: string[] = [];
    let valueXdr = "";

    try {
      topicsXdr = (event.topic ?? []).map((topic, index) =>
        toXdrBase64(topic, `topic[${index}]`),
      );
      valueXdr = event.value === undefined ? "" : toXdrBase64(event.value, "value");
    } catch (error) {
      if (error instanceof MuxFlowError) {
        return {
          status: "rejected",
          topicsXdr,
          valueXdr,
          emittingContractId,
          reason: error.code,
          message: error.message,
          details: error.details,
        };
      }
      return {
        status: "rejected",
        topicsXdr,
        valueXdr,
        emittingContractId,
        reason: "MALFORMED_EVENT",
        message: "event XDR could not be serialized",
      };
    }

    if (event.type && event.type !== "contract") {
      return {
        status: "ignored",
        topicsXdr,
        valueXdr,
        emittingContractId,
        reason: "UNSUPPORTED_EVENT_TYPE",
        message: `event type ${event.type} is not a contract event`,
        details: { eventType: event.type },
      };
    }

    const context: SacEventDecodeContext = {
      networkId: this.config.networkId,
      assetContractId: this.config.assetContractId,
      destinationContractId: this.config.destinationContractId,
      expectedAsset: this.config.expectedAsset,
      eventId: event.id,
      ledger: event.ledger,
      ledgerClosedAt: event.ledgerClosedAt,
      transactionHash: event.txHash,
      transactionIndex: event.transactionIndex,
      operationIndex: event.operationIndex,
      emittingContractId,
      topicsXdr,
      valueXdr,
    };

    const result = decodeSacTransferEvent(context);
    if (result.status === "accepted") {
      return {
        status: "accepted",
        topicsXdr,
        valueXdr,
        emittingContractId,
        payment: result.payment,
      };
    }
    return {
      status: result.status,
      topicsXdr,
      valueXdr,
      emittingContractId,
      reason: result.reason,
      message: result.message,
      details: result.details,
    };
  }
}

export * from "@muxflow/stellar";
export type { DecodedSacTransfer };
