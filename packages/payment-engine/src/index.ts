import {
  MuxFlowError,
  eventSourceIdentity,
  paymentSourceIdentity,
  type DecodedSacTransfer,
  type LedgerEntry,
  type Payment,
} from "@muxflow/core";
import {
  findCustomerById,
  findPaymentBySource,
  insertChainEvent,
  insertPayment,
  listPayments as listPaymentRows,
  mapPayment,
  type Database,
  type PaymentWithAssetRow,
  type Queryable,
} from "@muxflow/database";
import { AttributionEngine } from "@muxflow/attribution";
import {
  SacEventDecoder,
  type DecodedEventResult,
  type RpcEventLike,
} from "@muxflow/event-decoder";
import { LedgerService } from "@muxflow/ledger";
import type { WebhookService } from "@muxflow/webhooks";
import { isValidContractId } from "@muxflow/stellar";

export interface PaymentEngineConfig {
  tenantId: string;
  networkId: string;
  assetId: string;
  assetCode: string;
  assetContractId: string;
  destinationContractId: string;
  assetDecimals: number;
  expectedAsset: string;
  webhookService?: WebhookService;
}

export interface TransactionVerification {
  status: "unverified" | "SUCCESS" | "FAILED" | "NOT_FOUND";
  ledger?: number;
  verifiedAt?: string;
}

export type EventProcessingStatus =
  | "processed"
  | "duplicate"
  | "ignored"
  | "rejected"
  | "unmatched";

export interface EventProcessingResult {
  status: EventProcessingStatus;
  chainEventId: string;
  payment: Payment | null;
  ledgerEntry: LedgerEntry | null;
  reason: string | null;
  inserted: boolean;
}

export interface PaymentListResult {
  items: Payment[];
  nextCursor: string | null;
}

function compareRpcEvents(left: RpcEventLike, right: RpcEventLike): number {
  if (left.ledger !== right.ledger) return left.ledger - right.ledger;
  if (left.transactionIndex !== right.transactionIndex) {
    return left.transactionIndex - right.transactionIndex;
  }
  if (left.operationIndex !== right.operationIndex) {
    return left.operationIndex - right.operationIndex;
  }
  return left.id.localeCompare(right.id);
}

export class PaymentEngine {
  readonly database: Database;
  readonly config: PaymentEngineConfig;
  readonly decoder: SacEventDecoder;

  constructor(options: { database: Database; config: PaymentEngineConfig }) {
    this.database = options.database;
    this.config = options.config;
    this.decoder = new SacEventDecoder({
      tenantId: options.config.tenantId,
      networkId: options.config.networkId,
      assetContractId: options.config.assetContractId,
      destinationContractId: options.config.destinationContractId,
      expectedAsset: options.config.expectedAsset,
    });
  }

  async processEvent(
    event: RpcEventLike,
    verification: TransactionVerification,
  ): Promise<EventProcessingResult> {
    const decoded = this.decoder.decode(event);
    return this.persistDecodedEvent(event, decoded, verification);
  }

  async processBatch(
    events: Array<{ event: RpcEventLike; verification: TransactionVerification }>,
  ): Promise<EventProcessingResult[]> {
    const sorted = [...events].sort((left, right) => compareRpcEvents(left.event, right.event));
    const results: EventProcessingResult[] = [];
    for (const item of sorted) {
      results.push(await this.processEvent(item.event, item.verification));
    }
    return results;
  }

  private async persistDecodedEvent(
    event: RpcEventLike,
    decoded: DecodedEventResult,
    verification: TransactionVerification,
  ): Promise<EventProcessingResult> {
    const contractId = isValidContractId(decoded.emittingContractId)
      ? decoded.emittingContractId
      : this.config.assetContractId;
    const sourceIdentity = eventSourceIdentity({
      networkId: this.config.networkId,
      contractId,
      eventId: event.id,
    });

    let decodeStatus = decoded.status;
    let rejectionReason: string | null =
      decoded.status === "rejected" || decoded.status === "ignored" ? decoded.reason ?? null : null;
    const transactionStatus: "unverified" | "SUCCESS" | "FAILED" | "NOT_FOUND" =
      verification.status;

    if (decoded.status === "accepted" && verification.status !== "SUCCESS") {
      decodeStatus = "rejected";
      rejectionReason =
        verification.status === "FAILED"
          ? "FAILED_TRANSACTION"
          : verification.status === "unverified"
            ? "TRANSACTION_UNVERIFIED"
            : "TRANSACTION_NOT_FOUND";
    }

    const rawEvent = {
      id: event.id,
      type: event.type ?? "contract",
      ledger: event.ledger,
      ledgerClosedAt: event.ledgerClosedAt,
      transactionIndex: event.transactionIndex,
      operationIndex: event.operationIndex,
      txHash: event.txHash,
      contractId: decoded.emittingContractId,
      topic: decoded.topicsXdr,
      value: decoded.valueXdr,
      inSuccessfulContractCall: event.inSuccessfulContractCall ?? null,
    };

    return this.database.transaction(async (client) => {
      const chainEventResult = await insertChainEvent(client, {
        tenantId: this.config.tenantId,
        networkId: this.config.networkId,
        contractId,
        eventId: event.id,
        sourceIdentity,
        ledger: event.ledger,
        ledgerClosedAt: event.ledgerClosedAt,
        transactionHash: event.txHash,
        transactionIndex: event.transactionIndex,
        operationIndex: event.operationIndex,
        eventType: event.type ?? "contract",
        topicsXdr: decoded.topicsXdr,
        valueXdr: decoded.valueXdr,
        rawEvent,
        decodeStatus,
        rejectionReason,
        decodedPayload: decoded.payment
          ? (decoded.payment as unknown as Record<string, unknown>)
          : decoded.details
            ? { details: decoded.details }
            : null,
        transactionStatus,
        transactionVerifiedAt: verification.verifiedAt ?? new Date().toISOString(),
        processedAt: new Date().toISOString(),
      });

      if (decodeStatus !== "accepted" || !decoded.payment) {
        return {
          status: decodeStatus === "ignored" ? "ignored" : "rejected",
          chainEventId: chainEventResult.event.id,
          payment: null,
          ledgerEntry: null,
          reason: rejectionReason,
          inserted: chainEventResult.inserted,
        };
      }

      if (!chainEventResult.inserted && chainEventResult.event.decode_status !== "accepted") {
        return {
          status: chainEventResult.event.decode_status === "ignored" ? "ignored" : "rejected",
          chainEventId: chainEventResult.event.id,
          payment: null,
          ledgerEntry: null,
          reason: chainEventResult.event.rejection_reason,
          inserted: false,
        };
      }

      if (chainEventResult.event.transaction_status !== "SUCCESS") {
        return {
          status: "rejected",
          chainEventId: chainEventResult.event.id,
          payment: null,
          ledgerEntry: null,
          reason:
            chainEventResult.event.transaction_status === "FAILED"
              ? "FAILED_TRANSACTION"
              : "TRANSACTION_NOT_FOUND",
          inserted: false,
        };
      }

      const existingPayment = await findPaymentBySource(
        client,
        this.config.networkId,
        this.config.assetContractId,
        event.id,
      );
      if (existingPayment) {
        return {
          status: "duplicate",
          chainEventId: chainEventResult.event.id,
          payment: mapPayment(existingPayment, existingPayment.asset_decimals),
          ledgerEntry: null,
          reason: "DUPLICATE_EVENT",
          inserted: false,
        };
      }

      const payment = await this.createPaymentAndAccounting(
        client,
        chainEventResult.event.id,
        decoded.payment,
      );
      return {
        status: payment.attributionStatus === "attributed" ? "processed" : "unmatched",
        chainEventId: chainEventResult.event.id,
        payment: payment.payment,
        ledgerEntry: payment.ledgerEntry,
        reason: payment.attributionStatus === "unmatched" ? "UNKNOWN_MUXED_ID" : null,
        inserted: chainEventResult.inserted,
      };
    });
  }

  private async createPaymentAndAccounting(
    client: Queryable,
    chainEventId: string,
    decoded: DecodedSacTransfer,
  ): Promise<{
    payment: Payment;
    ledgerEntry: LedgerEntry | null;
    attributionStatus: "attributed" | "unmatched" | "rejected";
  }> {
    const attribution = await new AttributionEngine(client).attribute({
      tenantId: this.config.tenantId,
      networkId: this.config.networkId,
      contractId: this.config.destinationContractId,
      muxedId: decoded.muxedId,
    });

    const attributed = attribution.status === "attributed" && attribution.customerId !== null;
    const paymentSource = paymentSourceIdentity({
      networkId: this.config.networkId,
      contractId: this.config.assetContractId,
      eventId: decoded.eventId,
    });
    const confirmedAt = new Date().toISOString();
    const paymentResult = await insertPayment(client, {
      tenantId: this.config.tenantId,
      networkId: this.config.networkId,
      assetId: this.config.assetId,
      assetContractId: this.config.assetContractId,
      destinationContractId: this.config.destinationContractId,
      chainEventId,
      eventId: decoded.eventId,
      sourceIdentity: paymentSource,
      transactionHash: decoded.transactionHash,
      ledger: decoded.ledger,
      customerId: attributed ? attribution.customerId : null,
      muxedId: decoded.muxedId,
      amountRaw: decoded.amountRaw,
      paymentStatus: "confirmed",
      attributionStatus: attribution.status,
      accountingStatus: attributed ? "posted" : "not_applicable",
      webhookStatus: attributed && this.config.webhookService ? "pending" : "not_applicable",
      rejectionReason: null,
      confirmedAt,
    });

    const payment = mapPayment(paymentResult.payment, paymentResult.payment.asset_decimals);
    if (!attributed) {
      return { payment, ledgerEntry: null, attributionStatus: attribution.status };
    }

    const ledgerResult = await new LedgerService(client).postPaymentCredit({
      tenantId: this.config.tenantId,
      networkId: this.config.networkId,
      assetId: this.config.assetId,
      contractId: this.config.assetContractId,
      customerId: attribution.customerId!,
      paymentId: payment.id,
      chainEventId,
      eventId: decoded.eventId,
      transactionHash: decoded.transactionHash,
      ledger: decoded.ledger,
      amountRaw: decoded.amountRaw,
    });
    if (!ledgerResult.inserted) {
      throw new MuxFlowError(
        "RECONCILIATION_ERROR",
        "payment was newly inserted but its ledger credit already existed",
        { details: { paymentId: payment.id, eventId: decoded.eventId } },
      );
    }

    if (this.config.webhookService) {
      const customerRow = await findCustomerById(
        client,
        this.config.tenantId,
        attribution.customerId!,
      );
      if (!customerRow) {
        throw new MuxFlowError("CUSTOMER_NOT_FOUND", "attributed customer disappeared");
      }
      await this.config.webhookService.enqueuePaymentConfirmed(client, {
        payment,
        externalCustomerId: customerRow.external_id,
        assetCode: this.config.assetCode,
      });
    }

    return {
      payment,
      ledgerEntry: ledgerResult.entry,
      attributionStatus: attribution.status,
    };
  }

  async getPayment(paymentId: string): Promise<Payment | null> {
    const result = await this.database.query<PaymentWithAssetRow>(
      `SELECT p.*, a.decimals AS asset_decimals
       FROM payments p JOIN assets a ON a.id = p.asset_id
       WHERE p.tenant_id = $1 AND p.id = $2`,
      [this.config.tenantId, paymentId],
    );
    const row = result.rows[0];
    return row ? mapPayment(row, row.asset_decimals) : null;
  }

  async listPayments(input?: {
    customerId?: string;
    paymentStatus?: PaymentWithAssetRow["payment_status"];
    attributionStatus?: PaymentWithAssetRow["attribution_status"];
    limit?: number;
    cursor?: string | null;
  }): Promise<PaymentListResult> {
    const page = await listPaymentRows(this.database, {
      tenantId: this.config.tenantId,
      customerId: input?.customerId,
      paymentStatus: input?.paymentStatus,
      attributionStatus: input?.attributionStatus,
      limit: input?.limit,
      cursor: input?.cursor,
    });
    return {
      items: page.payments.map((row) => mapPayment(row, row.asset_decimals)),
      nextCursor: page.nextCursor,
    };
  }
}
