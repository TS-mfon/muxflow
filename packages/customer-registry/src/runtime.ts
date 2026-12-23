import {
  MuxFlowError,
  getSep0011Asset,
  type AssetConfig,
  type MuxFlowEnv,
  type NetworkConfig,
} from "@muxflow/core";
import {
  DEFAULT_TENANT_ID,
  getDefaultTenant,
  getTenantById,
  getNetwork,
  getRuntimeConfig,
  getAssetById,
  mapAsset,
  mapNetwork,
  upsertAsset,
  upsertNetwork,
  upsertRuntimeConfig,
  type Database,
} from "@muxflow/database";
import { assertContractId, KNOWN_NETWORKS } from "@muxflow/stellar";

export interface RuntimeConfig {
  tenantId: string;
  network: NetworkConfig;
  asset: AssetConfig;
  destinationContractId: string;
  indexerStartLedger: number | null;
}

export interface BootstrapRuntimeOptions {
  tenantId?: string;
  indexerStartLedger?: number | null;
}

export function assertSacDestinationCompatibility(
  assetContractId: string,
  destinationContractId: string,
): void {
  if (assetContractId !== destinationContractId) {
    throw new MuxFlowError(
      "UNSUPPORTED_PAYMENT_PATH",
      "MUXFLOW's verified SAC-only path requires MUXFLOW_DESTINATION_CONTRACT_ID to equal MUXFLOW_ASSET_CONTRACT_ID",
      {
        details: {
          assetContractId,
          destinationContractId,
          reason:
            "A Stellar Asset Contract transfer event emits from the asset contract and must target a W address derived from that same contract.",
        },
      },
    );
  }
}

export async function bootstrapRuntimeConfig(
  database: Database,
  env: MuxFlowEnv,
  options?: BootstrapRuntimeOptions,
): Promise<RuntimeConfig> {
  const tenant = options?.tenantId
    ? await getTenantById(database, options.tenantId)
    : await getDefaultTenant(database);
  if (!tenant) {
    throw new MuxFlowError("NOT_FOUND", `tenant ${options?.tenantId} was not found`);
  }
  const tenantId = tenant.id ?? DEFAULT_TENANT_ID;

  const knownNetwork = KNOWN_NETWORKS[env.MUXFLOW_NETWORK];
  if (knownNetwork && knownNetwork.passphrase !== env.MUXFLOW_NETWORK_PASSPHRASE) {
    throw new MuxFlowError(
      "WRONG_NETWORK",
      "configured network passphrase does not match the selected Stellar network",
      {
        details: {
          networkId: env.MUXFLOW_NETWORK,
          expectedPassphrase: knownNetwork.passphrase,
          actualPassphrase: env.MUXFLOW_NETWORK_PASSPHRASE,
        },
      },
    );
  }

  const assetContractId = assertContractId(
    env.MUXFLOW_ASSET_CONTRACT_ID,
    "MUXFLOW_ASSET_CONTRACT_ID",
  );
  const destinationContractId = assertContractId(
    env.MUXFLOW_DESTINATION_CONTRACT_ID,
    "MUXFLOW_DESTINATION_CONTRACT_ID",
  );
  assertSacDestinationCompatibility(assetContractId, destinationContractId);

  let sep0011Asset: string;
  try {
    sep0011Asset = getSep0011Asset(env.MUXFLOW_ASSET_CODE, env.MUXFLOW_ASSET_ISSUER ?? null);
  } catch (error) {
    throw new MuxFlowError("INVALID_ASSET", "asset configuration is invalid", {
      cause: error,
      details: {
        code: env.MUXFLOW_ASSET_CODE,
        issuer: env.MUXFLOW_ASSET_ISSUER ?? null,
      },
    });
  }

  await upsertNetwork(database, {
    id: env.MUXFLOW_NETWORK,
    name: knownNetwork?.name ?? `Custom Stellar network (${env.MUXFLOW_NETWORK})`,
    passphrase: env.MUXFLOW_NETWORK_PASSPHRASE,
    rpcUrl: env.MUXFLOW_RPC_URL,
    minimumProtocolVersion: 30,
    enabled: true,
  });

  const asset = await upsertAsset(database, {
    networkId: env.MUXFLOW_NETWORK,
    code: env.MUXFLOW_ASSET_CODE,
    issuer: env.MUXFLOW_ASSET_ISSUER ?? null,
    contractId: assetContractId,
    decimals: env.MUXFLOW_ASSET_DECIMALS,
    sep0011Asset,
    enabled: true,
  });

  await upsertRuntimeConfig(database, {
    tenantId,
    networkId: env.MUXFLOW_NETWORK,
    assetId: asset.id,
    destinationContractId,
    indexerStartLedger: options?.indexerStartLedger ?? null,
  });

  return loadRuntimeConfig(database, tenantId);
}

export async function loadRuntimeConfig(
  database: Database,
  tenantId = DEFAULT_TENANT_ID,
): Promise<RuntimeConfig> {
  const config = await getRuntimeConfig(database, tenantId);
  if (!config) {
    throw new MuxFlowError(
      "INVALID_CONFIG",
      "runtime configuration is missing; run bootstrap or configure MUXFLOW environment variables",
      { details: { tenantId } },
    );
  }
  const networkRow = await getNetwork(database, config.network_id);
  if (!networkRow) {
    throw new MuxFlowError("INVALID_CONFIG", `configured network ${config.network_id} does not exist`);
  }
  if (!networkRow.enabled) {
    throw new MuxFlowError("INVALID_NETWORK", `configured network ${config.network_id} is disabled`);
  }
  const assetRow = await getAssetById(database, config.asset_id);
  if (!assetRow) {
    throw new MuxFlowError("INVALID_ASSET", `configured asset ${config.asset_id} does not exist`);
  }
  if (!assetRow.enabled) {
    throw new MuxFlowError("INVALID_ASSET", `configured asset ${assetRow.code} is disabled`);
  }
  if (assetRow.network_id !== networkRow.id) {
    throw new MuxFlowError(
      "INVALID_CONFIG",
      "runtime asset belongs to a different network than the runtime network",
    );
  }

  assertSacDestinationCompatibility(assetRow.contract_id, config.destination_contract_id);

  return {
    tenantId,
    network: mapNetwork(networkRow),
    asset: mapAsset(assetRow),
    destinationContractId: config.destination_contract_id,
    indexerStartLedger: config.indexer_start_ledger ? Number(config.indexer_start_ledger) : null,
  };
}

export function assertRuntimeMatches(
  runtime: RuntimeConfig,
  input: { networkId?: string | null; contractId?: string | null },
): { networkId: string; contractId: string } {
  const networkId = input.networkId ?? runtime.network.id;
  if (networkId !== runtime.network.id) {
    throw new MuxFlowError(
      "WRONG_NETWORK",
      "requested network does not match the configured MUXFLOW network",
      {
        details: {
          requestedNetworkId: networkId,
          configuredNetworkId: runtime.network.id,
        },
      },
    );
  }

  const contractId = assertContractId(
    input.contractId ?? runtime.destinationContractId,
    "destinationContractId",
  );
  if (contractId !== runtime.destinationContractId) {
    throw new MuxFlowError(
      "WRONG_DESTINATION_CONTRACT",
      "requested destination contract does not match the configured MUXFLOW contract",
      {
        details: {
          requestedContractId: contractId,
          configuredContractId: runtime.destinationContractId,
        },
      },
    );
  }

  return { networkId, contractId };
}
