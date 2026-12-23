import { type Api, Server } from "@stellar/stellar-sdk/rpc";
import { MuxFlowError } from "@muxflow/core";
import { createStellarRpcHttpAdapter } from "./http.js";

export interface StellarRpcClientOptions {
  rpcUrl: string;
  expectedPassphrase?: string;
  minimumProtocolVersion?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  requestTimeoutMs?: number;
  allowHttp?: boolean;
}

export interface RpcCompatibility {
  rpcUrl: string;
  status: string;
  passphrase: string;
  protocolVersion: number;
  latestLedger: number;
  oldestLedger: number;
  ledgerRetentionWindow: number;
  latestLedgerCloseTime: string;
}

export interface SacVerificationResult {
  assetContractId: string;
  executableType: string;
  isSac: boolean;
  metadata?: Record<string, unknown>;
}

export class StellarRpcClient {
  readonly server: Server;
  readonly rpcUrl: string;
  private readonly expectedPassphrase: string | undefined;
  private readonly minimumProtocolVersion: number;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly requestTimeoutMs: number;

  constructor(options: StellarRpcClientOptions) {
    this.rpcUrl = options.rpcUrl;
    this.expectedPassphrase = options.expectedPassphrase;
    this.minimumProtocolVersion = options.minimumProtocolVersion ?? 30;
    this.maxRetries = options.maxRetries ?? 3;
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? 250;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 15_000;
    if (!Number.isInteger(this.requestTimeoutMs) || this.requestTimeoutMs <= 0) {
      throw new MuxFlowError(
        "INVALID_CONFIG",
        "requestTimeoutMs must be a positive integer number of milliseconds",
        { details: { requestTimeoutMs: options.requestTimeoutMs } },
      );
    }
    const allowHttp = options.allowHttp ?? false;
    this.server = new Server(options.rpcUrl, {
      timeout: this.requestTimeoutMs,
      ...(allowHttp ? { allowHttp: true } : {}),
    });
    this.server.httpClient.defaults.adapter = createStellarRpcHttpAdapter(
      this.requestTimeoutMs,
    ) as unknown as typeof this.server.httpClient.defaults.adapter;
  }

  private async withRetry<T>(operation: () => Promise<T>, label: string): Promise<T> {
    let attempt = 0;
    let lastError: unknown;
    while (attempt <= this.maxRetries) {
      try {
        return await operation();
      } catch (error) {
        lastError = error;
        if (error instanceof MuxFlowError) {
          if (
            error.code === "RPC_NETWORK_MISMATCH" ||
            error.code === "RPC_PROTOCOL_UNSUPPORTED" ||
            error.code === "INVALID_CONFIG"
          ) {
            throw error;
          }
        }
        if (attempt === this.maxRetries) break;
        const delay = this.retryBaseDelayMs * 2 ** attempt;
        await new Promise((resolve) => setTimeout(resolve, delay));
        attempt += 1;
      }
    }
    throw new MuxFlowError(
      "RPC_UNAVAILABLE",
      `Stellar RPC ${label} failed after retries against ${this.rpcUrl} (timeout ${this.requestTimeoutMs}ms)`,
      {
        cause: lastError,
        details: {
          operation: label,
          rpcUrl: this.rpcUrl,
          timeoutMs: this.requestTimeoutMs,
          attempts: this.maxRetries + 1,
          cause: lastError instanceof Error ? lastError.message : String(lastError),
        },
      },
    );
  }

  async getHealth(): Promise<Api.GetHealthResponse> {
    return this.withRetry(() => this.server.getHealth(), "getHealth");
  }

  async getNetwork(): Promise<Api.GetNetworkResponse> {
    return this.withRetry(() => this.server.getNetwork(), "getNetwork");
  }

  async getLatestLedger(): Promise<Api.GetLatestLedgerResponse> {
    return this.withRetry(() => this.server.getLatestLedger(), "getLatestLedger");
  }

  async getEvents(request: Api.GetEventsRequest): Promise<Api.GetEventsResponse> {
    return this.withRetry(() => this.server.getEvents(request), "getEvents");
  }

  async getTransaction(hash: string): Promise<Api.GetTransactionResponse> {
    return this.withRetry(() => this.server.getTransaction(hash), "getTransaction");
  }

  async verifyCompatibility(): Promise<RpcCompatibility> {
    const [health, network, latest] = await Promise.all([
      this.getHealth(),
      this.getNetwork(),
      this.getLatestLedger(),
    ]);

    if (health.status !== "healthy") {
      throw new MuxFlowError("RPC_UNAVAILABLE", `Stellar RPC is not healthy: ${health.status}`);
    }
    if (this.expectedPassphrase && network.passphrase !== this.expectedPassphrase) {
      throw new MuxFlowError(
        "RPC_NETWORK_MISMATCH",
        "configured network passphrase does not match the RPC network",
        {
          details: {
            expectedPassphrase: this.expectedPassphrase,
            actualPassphrase: network.passphrase,
          },
        },
      );
    }
    const protocolVersion = Number(network.protocolVersion);
    if (!Number.isFinite(protocolVersion)) {
      throw new MuxFlowError(
        "RPC_PROTOCOL_UNSUPPORTED",
        `RPC returned an invalid protocol version: ${network.protocolVersion}`,
      );
    }
    if (protocolVersion < this.minimumProtocolVersion) {
      throw new MuxFlowError(
        "RPC_PROTOCOL_UNSUPPORTED",
        `RPC protocol version ${protocolVersion} is below required ${this.minimumProtocolVersion}`,
      );
    }

    return {
      rpcUrl: this.rpcUrl,
      status: health.status,
      passphrase: network.passphrase,
      protocolVersion,
      latestLedger: health.latestLedger,
      oldestLedger: health.oldestLedger,
      ledgerRetentionWindow: health.ledgerRetentionWindow,
      latestLedgerCloseTime: latest.closeTime,
    };
  }

  async verifyTransactionSuccess(hash: string): Promise<{
    ok: boolean;
    status: "SUCCESS" | "FAILED" | "NOT_FOUND";
    ledger?: number;
    transaction?: Api.GetTransactionResponse;
  }> {
    const result = await this.getTransaction(hash);
    if (result.status === "SUCCESS") {
      return { ok: true, status: "SUCCESS", ledger: result.ledger, transaction: result };
    }
    if (result.status === "FAILED") {
      return { ok: false, status: "FAILED", ledger: result.ledger, transaction: result };
    }
    return { ok: false, status: "NOT_FOUND", transaction: result };
  }

  async verifySacContract(contractId: string): Promise<SacVerificationResult> {
    try {
      const instance = await this.withRetry(
        () => this.server.getContractInstance(contractId),
        "getContractInstance",
      );
      return {
        assetContractId: contractId,
        executableType: instance.executable.type,
        isSac: instance.executable.type === "contractExecutableStellarAsset",
      };
    } catch (error) {
      if (error instanceof MuxFlowError) throw error;
      const maybe = error as { code?: number; message?: string };
      if (maybe.code === 404) {
        throw new MuxFlowError(
          "INVALID_ASSET",
          `contract ${contractId} was not found on the configured Stellar RPC`,
          { cause: error, details: { contractId } },
        );
      }
      throw new MuxFlowError(
        "RPC_UNAVAILABLE",
        `unable to verify Stellar Asset Contract ${contractId} on ${this.rpcUrl}`,
        {
          cause: error,
          details: {
            contractId,
            rpcUrl: this.rpcUrl,
            cause: error instanceof Error ? error.message : String(error),
          },
        },
      );
    }
  }
}

