import type { FastifyReply } from "fastify";
import { ZodError, type ZodType } from "zod";
import { MuxFlowError, type MuxFlowErrorCode } from "@muxflow/core";

const NOT_FOUND_CODES: ReadonlySet<MuxFlowErrorCode> = new Set([
  "CUSTOMER_NOT_FOUND",
  "DEPOSIT_DESTINATION_NOT_FOUND",
  "PAYMENT_NOT_FOUND",
  "WEBHOOK_NOT_FOUND",
  "RECONCILIATION_RUN_NOT_FOUND",
  "API_KEY_NOT_FOUND",
  "JOB_NOT_FOUND",
  "NOT_FOUND",
]);

const CONFLICT_CODES: ReadonlySet<MuxFlowErrorCode> = new Set([
  "DUPLICATE_CUSTOMER",
  "DUPLICATE_MUXED_ID",
  "DUPLICATE_EVENT",
  "ID_REUSE_FORBIDDEN",
  "IDEMPOTENCY_CONFLICT",
  "INVALID_STATE_TRANSITION",
]);

const BAD_REQUEST_CODES: ReadonlySet<MuxFlowErrorCode> = new Set([
  "INVALID_CONFIG",
  "INVALID_ADDRESS",
  "INVALID_CONTRACT_ID",
  "INVALID_MUXED_ID",
  "INVALID_AMOUNT",
  "INVALID_NETWORK",
  "INVALID_ASSET",
  "WRONG_NETWORK",
  "WRONG_ASSET",
  "WRONG_ASSET_CONTRACT",
  "WRONG_CONTRACT",
  "WRONG_DESTINATION_CONTRACT",
  "INVALID_INPUT",
  "UNSUPPORTED_PAYMENT_PATH",
]);

export function httpStatusForMuxFlowError(error: MuxFlowError): number {
  if (error.code === "UNAUTHORIZED") return 401;
  if (error.code === "FORBIDDEN") return 403;
  if (NOT_FOUND_CODES.has(error.code)) return 404;
  if (CONFLICT_CODES.has(error.code)) return 409;
  if (BAD_REQUEST_CODES.has(error.code)) return 400;
  if (error.code === "WEBHOOK_URL_REJECTED") return 422;
  if (
    error.code === "WEBHOOK_SECRET_UNAVAILABLE" ||
    error.code === "RPC_UNAVAILABLE" ||
    error.code === "UNRECOVERABLE_RPC_GAP"
  ) {
    return 503;
  }
  return 500;
}

export function parseWithSchema<T>(schema: ZodType<T>, value: unknown): T {
  try {
    return schema.parse(value);
  } catch (error) {
    if (error instanceof ZodError) {
      throw new MuxFlowError("INVALID_INPUT", "request validation failed", {
        details: { issues: error.issues },
      });
    }
    throw error;
  }
}

export function sendErrorEnvelope(reply: FastifyReply, error: MuxFlowError) {
  return reply.code(httpStatusForMuxFlowError(error)).send({
    success: false,
    error: {
      code: error.code,
      message: error.message,
      ...(error.details ? { details: error.details } : {}),
    },
  });
}
