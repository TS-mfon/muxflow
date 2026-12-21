import {
  Address,
  StrKey,
  encodeMuxedContractAddress as sdkEncodeMuxedContractAddress,
  extractBaseAddress as sdkExtractBaseAddress,
} from "@stellar/stellar-sdk";
import {
  MuxFlowError,
  parseUint64,
  type Uint64Input,
  uint64ToDecimalString,
} from "@muxflow/core";

export interface DecodedMuxedContractAddress {
  depositAddress: string;
  contractId: string;
  muxedId: bigint;
  muxedIdDecimal: string;
}

export function isValidContractId(contractId: string): boolean {
  return typeof contractId === "string" && StrKey.isValidContract(contractId);
}

export function assertContractId(contractId: string, field = "contractId"): string {
  if (!isValidContractId(contractId)) {
    throw new MuxFlowError(
      "INVALID_CONTRACT_ID",
      `${field} must be a valid Stellar contract address (C...)`,
      { details: { field, contractId } },
    );
  }
  return contractId;
}

export function isValidMuxedContractAddress(address: string): boolean {
  return typeof address === "string" && StrKey.isValidMuxedContract(address);
}

export function encodeMuxedContractAddress(
  contractId: string,
  muxedId: Uint64Input,
): string {
  assertContractId(contractId);
  const id = parseUint64(muxedId);
  return sdkEncodeMuxedContractAddress(contractId, uint64ToDecimalString(id));
}

export function decodeMuxedContractAddress(address: string): DecodedMuxedContractAddress {
  if (!isValidMuxedContractAddress(address)) {
    throw new MuxFlowError(
      "INVALID_ADDRESS",
      "deposit address must be a valid Stellar muxed contract address (W...)",
      { details: { address } },
    );
  }

  const raw = StrKey.decodeMuxedContract(address);
  if (raw.length !== 40) {
    throw new MuxFlowError("INVALID_ADDRESS", "muxed contract payload must be 40 bytes", {
      details: { address, length: raw.length },
    });
  }

  const contractId = StrKey.encodeContract(raw.subarray(0, 32));
  const muxedId = new DataView(raw.buffer, raw.byteOffset + 32, 8).getBigUint64(0);
  const roundTrip = sdkEncodeMuxedContractAddress(
    contractId,
    uint64ToDecimalString(muxedId),
  );
  if (roundTrip !== address) {
    throw new MuxFlowError(
      "INVALID_ADDRESS",
      "muxed contract address failed canonical round-trip validation",
      { details: { address } },
    );
  }

  return {
    depositAddress: address,
    contractId,
    muxedId,
    muxedIdDecimal: uint64ToDecimalString(muxedId),
  };
}

export function extractBaseContractId(address: string): string {
  if (isValidContractId(address)) return address;
  if (!isValidMuxedContractAddress(address)) {
    throw new MuxFlowError(
      "INVALID_ADDRESS",
      "address must be a contract (C...) or muxed contract (W...) address",
      { details: { address } },
    );
  }
  const base = sdkExtractBaseAddress(address);
  return assertContractId(base, "baseContractId");
}

export function muxedContractAddressToAddress(address: string): Address {
  if (!isValidMuxedContractAddress(address)) {
    throw new MuxFlowError(
      "INVALID_ADDRESS",
      "address must be a valid W... muxed contract address",
      { details: { address } },
    );
  }
  return Address.fromString(address);
}

