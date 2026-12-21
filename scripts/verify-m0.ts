import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MuxFlowError, UINT64_MAX } from "@muxflow/core";
import {
  StellarRpcClient,
  VERIFIED_TESTNET_ASSETS,
  decodeMuxedContractAddress,
  decodeSacTransferEvent,
  encodeMuxedContractAddress,
  isValidMuxedContractAddress,
} from "@muxflow/stellar";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const live = process.argv.includes("--live") || process.env.MUXFLOW_M0_LIVE === "1";

interface AssertionResult {
  id: string;
  description: string;
  passed: boolean;
  detail?: string;
}

const assertions: AssertionResult[] = [];

function check(id: string, description: string, fn: () => void | Promise<void>): Promise<void> {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      assertions.push({ id, description, passed: true });
    })
    .catch((error: unknown) => {
      assertions.push({
        id,
        description,
        passed: false,
        detail: error instanceof Error ? error.message : String(error),
      });
    });
}

function readJson<T>(relativePath: string): T {
  return JSON.parse(fs.readFileSync(path.join(repoRoot, relativePath), "utf8")) as T;
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const VALID_VECTORS = [
  {
    address: "WA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAAAAAWWC",
    contractId: "CA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUWDA",
    id: 0n,
  },
  {
    address: "WA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVAAAAAAAAAAAACWJY",
    contractId: "CA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUWDA",
    id: 9223372036854775808n,
  },
];

const INVALID_VECTORS = [
  "WA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAAAAAWWD",
  "WA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAAAAAWWCA",
  "WA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAAAAAAIOUI",
  "W47QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAAAADXHW",
  "WA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAAAAAWWA",
  "GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVSGZ",
];

async function main() {
  const sdkPackage = readJson<{ version: string }>("node_modules/@stellar/stellar-sdk/package.json");
  const nativeEvidence = readJson<any>("docs/evidence/m0-testnet-transfer.json");
  const usdcEvidence = readJson<any>("docs/evidence/m0-usdc-sac-evidence.json");

  await check("A0.1", "Official W address generation matches SEP-23 vectors", () => {
    for (const vector of VALID_VECTORS) {
      assert(
        encodeMuxedContractAddress(vector.contractId, vector.id) === vector.address,
        `generated address mismatch for id ${vector.id}`,
      );
    }
  });

  await check("A0.2", "W address decoding recovers the exact underlying contract", () => {
    for (const vector of VALID_VECTORS) {
      assert(
        decodeMuxedContractAddress(vector.address).contractId === vector.contractId,
        "decoded contract mismatch",
      );
    }
  });

  await check("A0.3", "W address decoding recovers the exact uint64 ID", () => {
    for (const vector of VALID_VECTORS) {
      assert(decodeMuxedContractAddress(vector.address).muxedId === vector.id, "decoded ID mismatch");
    }
  });

  await check("A0.4", "IDs above JavaScript's safe integer range round-trip", () => {
    const contractId = VALID_VECTORS[0]!.contractId;
    for (const id of [9223372036854775808n, UINT64_MAX]) {
      const address = encodeMuxedContractAddress(contractId, id);
      const decoded = decodeMuxedContractAddress(address);
      assert(decoded.muxedId === id, `ID ${id} did not round-trip`);
      assert(decoded.contractId === contractId, "contract did not round-trip");
    }
  });

  await check("A0.5", "Invalid checksums and trailing-bit vectors are rejected", () => {
    for (const vector of INVALID_VECTORS) {
      assert(!isValidMuxedContractAddress(vector), `invalid vector was accepted: ${vector}`);
      let threw = false;
      try {
        decodeMuxedContractAddress(vector);
      } catch (error) {
        threw = error instanceof MuxFlowError;
      }
      assert(threw, `invalid vector did not throw MuxFlowError: ${vector}`);
    }
  });

  await check("A0.6", "Invalid address prefixes are rejected", () => {
    for (const address of [
      "GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVSGZ",
      "CA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUWDA",
    ]) {
      assert(!isValidMuxedContractAddress(address), `wrong prefix accepted: ${address}`);
    }
  });

  await check("A0.7", "Address round-trip tests pass", () => {
    for (const vector of VALID_VECTORS) {
      const decoded = decodeMuxedContractAddress(vector.address);
      assert(decoded.depositAddress === vector.address, "round-trip mismatch");
    }
    const maxAddress = encodeMuxedContractAddress(
      nativeEvidence.transfer.contractId,
      UINT64_MAX,
    );
    assert(
      decodeMuxedContractAddress(maxAddress).depositAddress === maxAddress,
      "max ID round-trip mismatch",
    );
  });

  await check("A0.8", "SAC transfer interface is verified from spec and live testnet", () => {
    assert(
      nativeEvidence.transfer.transactionStatus === "SUCCESS",
      "live testnet transfer was not successful",
    );
    assert(
      nativeEvidence.transfer.depositAddress.startsWith("W"),
      "live testnet destination was not a W address",
    );
    assert(
      nativeEvidence.transfer.muxedId === UINT64_MAX.toString(),
      "live testnet transfer did not use the maximum uint64 ID",
    );
  });

  await check("A0.9", "Actual to_muxed_id event representation is verified", () => {
    const event = nativeEvidence.event;
    const result = decodeSacTransferEvent({
      networkId: "testnet",
      assetContractId: nativeEvidence.transfer.contractId,
      destinationContractId: nativeEvidence.transfer.contractId,
      expectedAsset: "native",
      eventId: event.id,
      ledger: event.ledger,
      ledgerClosedAt: event.ledgerClosedAt,
      transactionHash: event.transactionHash,
      transactionIndex: event.transactionIndex,
      operationIndex: event.operationIndex,
      emittingContractId: nativeEvidence.transfer.contractId,
      topicsXdr: event.topicXdr,
      valueXdr: event.valueXdr,
    });
    assert(result.status === "accepted", `live event decode failed: ${JSON.stringify(result)}`);
    assert(result.payment.muxedId === UINT64_MAX.toString(), "decoded muxed ID mismatch");
    assert(result.payment.amountRaw === nativeEvidence.transfer.amountStroops, "amount mismatch");
  });

  await check("A0.10", "Unsupported payment paths are explicitly rejected", () => {
    const event = nativeEvidence.event;
    const wrongAsset = decodeSacTransferEvent({
      networkId: "testnet",
      assetContractId: VERIFIED_TESTNET_ASSETS.USDC!.contractId,
      destinationContractId: nativeEvidence.transfer.contractId,
      expectedAsset: VERIFIED_TESTNET_ASSETS.USDC!.sep0011Asset,
      eventId: event.id,
      ledger: event.ledger,
      ledgerClosedAt: event.ledgerClosedAt,
      transactionHash: event.transactionHash,
      transactionIndex: event.transactionIndex,
      operationIndex: event.operationIndex,
      emittingContractId: nativeEvidence.transfer.contractId,
      topicsXdr: event.topicXdr,
      valueXdr: event.valueXdr,
    });
    assert(wrongAsset.status === "rejected", "wrong asset contract was not rejected");
  });

  await check("A0.11", "USDC SAC configuration matches live on-chain evidence", () => {
    const usdc = VERIFIED_TESTNET_ASSETS.USDC!;
    assert(
      usdc.contractId === usdcEvidence.usdc.sacContractId,
      "USDC contract ID mismatch",
    );
    assert(
      usdc.contractId === usdcEvidence.usdc.computedContractIdFromSdk,
      "SDK-computed USDC contract ID mismatch",
    );
    assert(
      usdcEvidence.usdc.instance.nativeInstance.val.contract_instance.executable ===
        "stellar_asset",
      "USDC contract executable is not stellar_asset",
    );
    assert(
      usdcEvidence.sampleTransferEvents.length > 0,
      "no live USDC transfer events captured",
    );
    for (const event of usdcEvidence.sampleTransferEvents) {
      assert(event.topics[3]?.native === usdc.sep0011Asset, "USDC sep0011 asset mismatch");
    }
  });

  await check("A0.12", "SDK version supports Protocol 30 / CAP-84", () => {
    const [major, minor] = sdkPackage.version.split(".").map(Number);
    assert(
      (major ?? 0) > 17 || ((major ?? 0) === 17 && (minor ?? 0) >= 3),
      `@stellar/stellar-sdk ${sdkPackage.version} is below 17.3.0`,
    );
  });

  if (live) {
    await check("LIVE.1", "Live testnet RPC reports Protocol 30 and expected network", async () => {
      const client = new StellarRpcClient({
        rpcUrl: "https://soroban-testnet.stellar.org",
        expectedPassphrase: "Test SDF Network ; September 2015",
        minimumProtocolVersion: 30,
      });
      const compatibility = await client.verifyCompatibility();
      assert(compatibility.status === "healthy", "RPC is not healthy");
      assert(compatibility.protocolVersion >= 30, "protocol version below 30");
      assert(compatibility.ledgerRetentionWindow > 0, "retention window missing");
    });

    await check("LIVE.2", "Recorded live transfer is still verifiable as SUCCESS", async () => {
      const client = new StellarRpcClient({
        rpcUrl: "https://soroban-testnet.stellar.org",
        expectedPassphrase: "Test SDF Network ; September 2015",
        minimumProtocolVersion: 30,
      });
      const result = await client.verifyTransactionSuccess(nativeEvidence.transfer.transactionHash);
      assert(result.ok, `recorded transaction status is ${result.status}`);
      assert(
        result.ledger === nativeEvidence.transfer.transactionLedger,
        "recorded transaction ledger mismatch",
      );
    });
  }

  const passed = assertions.filter((item) => item.passed).length;
  const failed = assertions.length - passed;
  const report = {
    scenario: "m0-technical-verification",
    status: failed === 0 ? "PASS" : "FAIL",
    generatedAt: new Date().toISOString(),
    liveRpcChecked: live,
    sdkVersion: sdkPackage.version,
    assertions: {
      total: assertions.length,
      passed,
      failed,
      results: assertions,
    },
    evidence: {
      nativeTransferTransaction: nativeEvidence.transfer.transactionHash,
      nativeTransferLedger: nativeEvidence.transfer.transactionLedger,
      usdcSacContract: usdcEvidence.usdc.sacContractId,
      usdcSampleEventCount: usdcEvidence.sampleTransferEvents.length,
    },
  };

  const outputPath = path.join(repoRoot, "docs/evidence/m0-verification-report.json");
  fs.writeFileSync(outputPath, `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(report, null, 2));
  if (failed > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

