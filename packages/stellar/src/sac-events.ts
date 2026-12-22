import {
  Address,
  StrKey,
  scValToBigInt,
  xdr,
} from "@stellar/stellar-sdk";
import {
  I128_MAX,
  MuxFlowError,
  UINT64_MAX,
  type DecodedSacTransfer,
  uint64ToDecimalString,
} from "@muxflow/core";

export interface SacEventDecodeContext {
  networkId: string;
  assetContractId: string;
  destinationContractId: string;
  expectedAsset: string;
  eventId: string;
  ledger: number;
  ledgerClosedAt: string;
  transactionHash: string;
  transactionIndex: number;
  operationIndex: number;
  emittingContractId: string;
  topicsXdr: string[];
  valueXdr: string;
}

export type SacTransferDecodeResult =
  | {
      status: "accepted";
      payment: DecodedSacTransfer;
    }
  | {
      status: "ignored" | "rejected";
      reason: string;
      message: string;
      details?: Record<string, unknown>;
    };

function decodeScVal(base64: string, field: string): xdr.ScVal {
  try {
    return xdr.ScVal.fromXDR(base64, "base64");
  } catch (error) {
    throw new MuxFlowError("MALFORMED_EVENT", `${field} is not valid ScVal XDR`, {
      details: { field },
      cause: error,
    });
  }
}

function rejected(
  reason: string,
  message: string,
  details?: Record<string, unknown>,
): SacTransferDecodeResult {
  return { status: "rejected", reason, message, details };
}

function ignored(
  reason: string,
  message: string,
  details?: Record<string, unknown>,
): SacTransferDecodeResult {
  return { status: "ignored", reason, message, details };
}

function decodeAddressTopic(
  topic: xdr.ScVal,
  field: string,
): { address: Address; text: string } {
  if (topic.type !== "scvAddress") {
    throw new MuxFlowError("UNSUPPORTED_PAYMENT_PATH", `${field} topic must be an address`, {
      details: { field, actualType: topic.type },
    });
  }
  try {
    const address = Address.fromScVal(topic);
    return { address, text: address.toString() };
  } catch (error) {
    throw new MuxFlowError("MALFORMED_EVENT", `${field} topic contains an invalid address`, {
      details: { field },
      cause: error,
    });
  }
}

function readMapEntry(
  entry: xdr.ScMapEntry,
  field: string,
): { key: string; value: xdr.ScVal } {
  if (entry.key.type !== "scvSymbol") {
    throw new MuxFlowError(
      "UNSUPPORTED_PAYMENT_PATH",
      `${field} data map keys must be symbols`,
      { details: { actualType: entry.key.type } },
    );
  }
  const key = entry.key.value;
  if (typeof key !== "string") {
    throw new MuxFlowError("MALFORMED_EVENT", `${field} map key is not a string`);
  }
  return { key, value: entry.val };
}

export function decodeSacTransferEvent(
  context: SacEventDecodeContext,
): SacTransferDecodeResult {
  if (context.emittingContractId !== context.assetContractId) {
    return rejected(
      "WRONG_ASSET_CONTRACT",
      "event was emitted by a contract outside the configured asset allowlist",
      {
        emittingContractId: context.emittingContractId,
        expectedAssetContractId: context.assetContractId,
      },
    );
  }

  if (context.topicsXdr.length === 0) {
    return rejected(
      "UNSUPPORTED_EVENT_SIGNATURE",
      "SAC event must contain at least one topic",
      { topicCount: context.topicsXdr.length },
    );
  }

  let topics: xdr.ScVal[];
  let data: xdr.ScVal;
  try {
    topics = context.topicsXdr.map((topic, index) =>
      decodeScVal(topic, `topics[${index}]`),
    );
    data = decodeScVal(context.valueXdr, "value");
  } catch (error) {
    if (error instanceof MuxFlowError) {
      return rejected(error.code, error.message, error.details);
    }
    return rejected("MALFORMED_EVENT", "event XDR could not be decoded");
  }

  const [eventNameTopic, fromTopic, toTopic, assetTopic] = topics;
  if (!eventNameTopic || eventNameTopic.type !== "scvSymbol") {
    return rejected(
      "UNSUPPORTED_EVENT_SIGNATURE",
      "first event topic must be a symbol",
    );
  }
  if (eventNameTopic.value !== "transfer") {
    return ignored(
      "UNSUPPORTED_EVENT_TYPE",
      `SAC event ${String(eventNameTopic.value)} is not a transfer`,
      { eventType: String(eventNameTopic.value) },
    );
  }
  if (topics.length !== 4) {
    return rejected(
      "UNSUPPORTED_EVENT_SIGNATURE",
      "SAC transfer event must contain exactly four topics",
      { topicCount: topics.length },
    );
  }

  let fromAddress: string;
  let toAddress: string;
  try {
    const from = decodeAddressTopic(fromTopic!, "from");
    if (from.address.type !== "account" && from.address.type !== "contract") {
      return rejected(
        "UNEXPECTED_ADDRESS_TYPE",
        "transfer source must be a non-muxed account or contract address",
        { sourceType: from.address.type },
      );
    }
    fromAddress = from.text;

    const to = decodeAddressTopic(toTopic!, "to");
    if (to.address.type !== "contract") {
      return rejected(
        "UNEXPECTED_ADDRESS_TYPE",
        "muxed contract transfer destination base must be a contract address",
        { destinationType: to.address.type },
      );
    }
    toAddress = to.text;
  } catch (error) {
    if (error instanceof MuxFlowError) {
      return rejected(error.code, error.message, error.details);
    }
    return rejected("MALFORMED_EVENT", "event address topic could not be decoded");
  }

  if (toAddress !== context.destinationContractId) {
    return rejected(
      "WRONG_DESTINATION_CONTRACT",
      "event destination contract does not match the configured destination contract",
      {
        destinationContractId: toAddress,
        expectedDestinationContractId: context.destinationContractId,
      },
    );
  }

  if (assetTopic?.type !== "scvString") {
    return rejected(
      "UNSUPPORTED_EVENT_SIGNATURE",
      "fourth event topic must be the SEP-11 asset string",
    );
  }
  if (assetTopic.value !== context.expectedAsset) {
    return rejected(
      "WRONG_ASSET",
      "event asset does not match the configured asset",
      {
        eventAsset: String(assetTopic.value),
        expectedAsset: context.expectedAsset,
      },
    );
  }

  if (data.type === "scvI128") {
    return ignored(
      "NON_MUXED_TRANSFER",
      "non-muxed SAC transfer has no to_muxed_id and is not a customer payment",
      { amountRaw: scValToBigInt(data).toString() },
    );
  }

  if (data.type !== "scvMap") {
    return rejected(
      "UNSUPPORTED_EVENT_SIGNATURE",
      "SAC transfer event data must be a map for muxed destinations",
      { actualType: data.type },
    );
  }

  let amountRaw: bigint | undefined;
  let muxedId: bigint | undefined;
  const seenKeys = new Set<string>();
  const entries = data.value ?? [];

  for (const entry of entries) {
    let key: string;
    let value: xdr.ScVal;
    try {
      const decoded = readMapEntry(entry, "transfer");
      key = decoded.key;
      value = decoded.value;
    } catch (error) {
      if (error instanceof MuxFlowError) {
        return rejected(error.code, error.message, error.details);
      }
      return rejected("MALFORMED_EVENT", "event data map entry could not be decoded");
    }

    if (seenKeys.has(key)) {
      return rejected("MALFORMED_EVENT", `duplicate event data key ${key}`);
    }
    seenKeys.add(key);

    if (key === "amount") {
      if (value.type !== "scvI128") {
        return rejected(
          "INVALID_AMOUNT",
          "transfer amount must be an i128",
          { actualType: value.type },
        );
      }
      amountRaw = scValToBigInt(value);
    } else if (key === "to_muxed_id") {
      if (value.type !== "scvU64") {
        return rejected(
          "INVALID_MUXED_ID",
          "muxed contract to_muxed_id must be an scvU64",
          { actualType: value.type },
        );
      }
      muxedId = scValToBigInt(value);
    } else {
      return rejected(
        "UNSUPPORTED_EVENT_SIGNATURE",
        `unsupported SAC transfer event data key: ${key}`,
        { key },
      );
    }
  }

  if (amountRaw === undefined) {
    return rejected("INVALID_AMOUNT", "transfer event is missing amount");
  }
  if (amountRaw <= 0n || amountRaw > I128_MAX) {
    return rejected(
      "INVALID_AMOUNT",
      "transfer amount must be a positive i128",
      { amountRaw: amountRaw.toString() },
    );
  }
  if (muxedId === undefined) {
    return rejected(
      "MISSING_MUXED_ID",
      "muxed SAC transfer event is missing to_muxed_id",
    );
  }
  if (muxedId < 0n || muxedId > UINT64_MAX) {
    return rejected(
      "INVALID_MUXED_ID",
      "to_muxed_id is outside the uint64 range",
      { muxedId: muxedId.toString() },
    );
  }

  const payment: DecodedSacTransfer = {
    networkId: context.networkId,
    assetContractId: context.assetContractId,
    destinationContractId: context.destinationContractId,
    eventId: context.eventId,
    ledger: context.ledger,
    ledgerClosedAt: context.ledgerClosedAt,
    transactionHash: context.transactionHash,
    transactionIndex: context.transactionIndex,
    operationIndex: context.operationIndex,
    fromAddress,
    toContractId: toAddress,
    muxedId: uint64ToDecimalString(muxedId),
    amountRaw: amountRaw.toString(10),
    asset: context.expectedAsset,
    topicsXdr: [...context.topicsXdr],
    valueXdr: context.valueXdr,
  };

  return { status: "accepted", payment };
}

export function contractIdFromScAddress(address: Address): string {
  if (address.type !== "contract") {
    throw new MuxFlowError(
      "UNEXPECTED_ADDRESS_TYPE",
      "expected a contract address",
      { details: { actualType: address.type } },
    );
  }
  return StrKey.encodeContract(address.toBuffer());
}

