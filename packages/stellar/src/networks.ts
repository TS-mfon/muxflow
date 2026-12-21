import type { AssetConfig, NetworkConfig } from "@muxflow/core";

export const STELLAR_TESTNET_PASSPHRASE = "Test SDF Network ; September 2015";
export const STELLAR_MAINNET_PASSPHRASE = "Public Global Stellar Network ; September 2015";
export const STELLAR_FUTURENET_PASSPHRASE = "Test SDF Future Network ; October 2022";

export const KNOWN_NETWORKS: Readonly<Record<string, NetworkConfig>> = Object.freeze({
  testnet: {
    id: "testnet",
    name: "Stellar Testnet",
    passphrase: STELLAR_TESTNET_PASSPHRASE,
    rpcUrl: "https://soroban-testnet.stellar.org",
    minimumProtocolVersion: 30,
    enabled: true,
  },
  mainnet: {
    id: "mainnet",
    name: "Stellar Mainnet",
    passphrase: STELLAR_MAINNET_PASSPHRASE,
    rpcUrl: "https://mainnet.stellar.validationcloud.io/v1/",
    minimumProtocolVersion: 30,
    enabled: false,
  },
  futurenet: {
    id: "futurenet",
    name: "Stellar Futurenet",
    passphrase: STELLAR_FUTURENET_PASSPHRASE,
    rpcUrl: "https://rpc-futurenet.stellar.org",
    minimumProtocolVersion: 30,
    enabled: false,
  },
});

export function getKnownNetwork(networkId: string): NetworkConfig {
  const network = KNOWN_NETWORKS[networkId];
  if (!network) {
    throw new Error(`unknown Stellar network: ${networkId}`);
  }
  return network;
}

export const VERIFIED_TESTNET_ASSETS: Readonly<Record<string, AssetConfig>> = Object.freeze({
  XLM: {
    id: "testnet:xlm",
    networkId: "testnet",
    code: "XLM",
    issuer: null,
    contractId: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
    decimals: 7,
    sep0011Asset: "native",
    enabled: true,
  },
  USDC: {
    id: "testnet:usdc",
    networkId: "testnet",
    code: "USDC",
    issuer: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
    contractId: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
    decimals: 7,
    sep0011Asset:
      "USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
    enabled: true,
  },
});

