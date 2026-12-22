import type { Api } from "@stellar/stellar-sdk/rpc";
import type { StellarRpcClient } from "@muxflow/stellar";
import type { RpcEventLike } from "@muxflow/event-decoder";

export interface RpcEventsRequestLike {
  filters: Array<{ type?: "contract" | "system"; contractIds?: string[]; topics?: string[][] }>;
  startLedger?: number;
  endLedger?: number;
  cursor?: string;
  limit?: number;
}

export interface RpcEventsPage {
  events: RpcEventLike[];
  cursor: string;
  latestLedger: number;
  oldestLedger: number;
  latestLedgerCloseTime?: string;
  oldestLedgerCloseTime?: string;
}

export interface RpcHealthLike {
  status: string;
  latestLedger: number;
  oldestLedger: number;
  ledgerRetentionWindow: number;
}

export interface RpcNetworkLike {
  passphrase: string;
  protocolVersion: number;
}

export interface RpcLatestLedgerLike {
  sequence: number;
  closeTime: string;
}

export interface RpcTransactionLike {
  status: "SUCCESS" | "FAILED" | "NOT_FOUND";
  ledger?: number;
}

export interface RpcEventSource {
  getHealth(): Promise<RpcHealthLike>;
  getNetwork(): Promise<RpcNetworkLike>;
  getLatestLedger(): Promise<RpcLatestLedgerLike>;
  getEvents(request: RpcEventsRequestLike): Promise<RpcEventsPage>;
  getTransaction(hash: string): Promise<RpcTransactionLike>;
}

export class StellarRpcEventSource implements RpcEventSource {
  constructor(private readonly client: StellarRpcClient) {}

  async getHealth(): Promise<RpcHealthLike> {
    const health = await this.client.getHealth();
    return {
      status: health.status,
      latestLedger: health.latestLedger,
      oldestLedger: health.oldestLedger,
      ledgerRetentionWindow: health.ledgerRetentionWindow,
    };
  }

  async getNetwork(): Promise<RpcNetworkLike> {
    const network = await this.client.getNetwork();
    return {
      passphrase: network.passphrase,
      protocolVersion: Number(network.protocolVersion),
    };
  }

  async getLatestLedger(): Promise<RpcLatestLedgerLike> {
    const latest = await this.client.getLatestLedger();
    return { sequence: latest.sequence, closeTime: latest.closeTime };
  }

  async getEvents(request: RpcEventsRequestLike): Promise<RpcEventsPage> {
    const response: Api.GetEventsResponse = await this.client.getEvents(
      request as unknown as Api.GetEventsRequest,
    );
    return {
      events: response.events as unknown as RpcEventLike[],
      cursor: response.cursor,
      latestLedger: response.latestLedger,
      oldestLedger: response.oldestLedger,
      latestLedgerCloseTime: response.latestLedgerCloseTime,
      oldestLedgerCloseTime: response.oldestLedgerCloseTime,
    };
  }

  async getTransaction(hash: string): Promise<RpcTransactionLike> {
    const result = await this.client.getTransaction(hash);
    if (result.status === "SUCCESS") {
      return { status: "SUCCESS", ledger: result.ledger };
    }
    if (result.status === "FAILED") {
      return { status: "FAILED", ledger: result.ledger };
    }
    return { status: "NOT_FOUND" };
  }
}
