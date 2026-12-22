import { MuxFlowError } from "@muxflow/core";
import {
  getCheckpoint,
  markCheckpointGap,
  updateCheckpointHealth,
  type Database,
} from "@muxflow/database";
import type { RpcCompatibility } from "@muxflow/stellar";

export interface CheckpointRecoveryResult {
  ok: boolean;
  status: "healthy" | "gap" | "no_checkpoint";
  lastCommittedLedger: number | null;
  oldestLedger: number;
  latestLedger: number;
  details: Record<string, unknown>;
}

export async function verifyCheckpointAgainstRpc(
  database: Database,
  input: {
    tenantId: string;
    networkId: string;
    contractId: string;
    streamName?: string;
    rpcCompatibility: Pick<RpcCompatibility, "oldestLedger" | "latestLedger">;
  },
): Promise<CheckpointRecoveryResult> {
  const checkpoint = await getCheckpoint(database, input);
  if (!checkpoint) {
    return {
      ok: true,
      status: "no_checkpoint",
      lastCommittedLedger: null,
      oldestLedger: input.rpcCompatibility.oldestLedger,
      latestLedger: input.rpcCompatibility.latestLedger,
      details: { message: "no checkpoint exists yet" },
    };
  }

  const lastCommitted = Number(checkpoint.last_committed_ledger);
  const { oldestLedger, latestLedger } = input.rpcCompatibility;

  if (lastCommitted > 0 && lastCommitted < oldestLedger) {
    const details = {
      message: "checkpoint is older than the RPC's oldest retained ledger",
      lastCommittedLedger: lastCommitted,
      oldestLedger,
      latestLedger,
      missingLedgerRange: { from: lastCommitted + 1, to: oldestLedger - 1 },
    };
    await markCheckpointGap(database, {
      tenantId: input.tenantId,
      networkId: input.networkId,
      contractId: input.contractId,
      streamName: input.streamName,
      details,
    });
    return {
      ok: false,
      status: "gap",
      lastCommittedLedger: lastCommitted,
      oldestLedger,
      latestLedger,
      details,
    };
  }

  await updateCheckpointHealth(database, {
    tenantId: input.tenantId,
    networkId: input.networkId,
    contractId: input.contractId,
    streamName: input.streamName,
    lastSeenLedger: latestLedger,
    lastError: null,
  });
  return {
    ok: true,
    status: "healthy",
    lastCommittedLedger: lastCommitted,
    oldestLedger,
    latestLedger,
    details: { lagLedgers: Math.max(0, latestLedger - lastCommitted) },
  };
}

export function assertRecoverableCheckpoint(result: CheckpointRecoveryResult): void {
  if (!result.ok) {
    throw new MuxFlowError(
      "UNRECOVERABLE_RPC_GAP",
      "RPC history no longer covers the durable checkpoint; configure an archive-capable RPC",
      { details: result.details },
    );
  }
}
