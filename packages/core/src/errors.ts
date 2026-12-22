export type MuxFlowErrorCode =
  | "INVALID_CONFIG"
  | "INVALID_ADDRESS"
  | "INVALID_CONTRACT_ID"
  | "INVALID_MUXED_ID"
  | "INVALID_AMOUNT"
  | "INVALID_NETWORK"
  | "INVALID_ASSET"
  | "UNSUPPORTED_PAYMENT_PATH"
  | "MALFORMED_EVENT"
  | "MISSING_MUXED_ID"
  | "WRONG_ASSET"
  | "WRONG_ASSET_CONTRACT"
  | "WRONG_CONTRACT"
  | "WRONG_DESTINATION_CONTRACT"
  | "WRONG_NETWORK"
  | "UNEXPECTED_ADDRESS_TYPE"
  | "UNSUPPORTED_EVENT_SIGNATURE"
  | "NON_MUXED_TRANSFER"
  | "FAILED_TRANSACTION"
  | "TRANSACTION_NOT_FOUND"
  | "DUPLICATE_EVENT"
  | "DUPLICATE_CUSTOMER"
  | "DUPLICATE_MUXED_ID"
  | "ID_REUSE_FORBIDDEN"
  | "ID_SPACE_EXHAUSTED"
  | "CUSTOMER_NOT_FOUND"
  | "DEPOSIT_DESTINATION_NOT_FOUND"
  | "PAYMENT_NOT_FOUND"
  | "WEBHOOK_NOT_FOUND"
  | "WEBHOOK_SECRET_UNAVAILABLE"
  | "RECONCILIATION_RUN_NOT_FOUND"
  | "JOB_NOT_FOUND"
  | "API_KEY_NOT_FOUND"
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "INVALID_INPUT"
  | "NOT_FOUND"
  | "INVALID_STATE_TRANSITION"
  | "UNRECOVERABLE_RPC_GAP"
  | "RPC_UNAVAILABLE"
  | "RPC_CURSOR_STALLED"
  | "RPC_NETWORK_MISMATCH"
  | "RPC_PROTOCOL_UNSUPPORTED"
  | "WEBHOOK_URL_REJECTED"
  | "WEBHOOK_SIGNATURE_INVALID"
  | "DATABASE_ERROR"
  | "IDEMPOTENCY_CONFLICT"
  | "RECONCILIATION_ERROR";

export class MuxFlowError extends Error {
  readonly code: MuxFlowErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    code: MuxFlowErrorCode,
    message: string,
    options?: { details?: Record<string, unknown>; cause?: unknown },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "MuxFlowError";
    this.code = code;
    this.details = options?.details;
  }
}

export function isMuxFlowError(error: unknown): error is MuxFlowError {
  return error instanceof MuxFlowError;
}

