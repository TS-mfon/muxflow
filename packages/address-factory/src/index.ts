import { MuxFlowError, type Uint64Input } from "@muxflow/core";
import { allocateMuxedId, type Queryable } from "@muxflow/database";
import {
  assertContractId,
  decodeMuxedContractAddress,
  encodeMuxedContractAddress,
  type DecodedMuxedContractAddress,
} from "@muxflow/stellar";

export interface AddressFactoryConfig {
  networkId: string;
  contractId: string;
}

export interface GeneratedDepositAddress extends DecodedMuxedContractAddress {
  networkId: string;
}

export class AddressFactory {
  readonly networkId: string;
  readonly contractId: string;

  constructor(config: AddressFactoryConfig) {
    this.networkId = config.networkId;
    this.contractId = assertContractId(config.contractId, "destinationContractId");
  }

  generate(muxedId: Uint64Input): GeneratedDepositAddress {
    const depositAddress = encodeMuxedContractAddress(this.contractId, muxedId);
    const decoded = decodeMuxedContractAddress(depositAddress);
    return { ...decoded, networkId: this.networkId };
  }

  decode(address: string): GeneratedDepositAddress {
    const decoded = decodeMuxedContractAddress(address);
    this.assertMatches(decoded.contractId);
    return { ...decoded, networkId: this.networkId };
  }

  assertMatches(contractId: string): void {
    if (contractId !== this.contractId) {
      throw new MuxFlowError(
        "WRONG_DESTINATION_CONTRACT",
        "muxed address base contract does not match the configured destination contract",
        { details: { actualContractId: contractId, expectedContractId: this.contractId } },
      );
    }
  }
}

export class MuxedIdAllocator {
  constructor(private readonly db: Queryable) {}

  async allocateAndGenerate(input: {
    networkId: string;
    contractId: string;
  }): Promise<GeneratedDepositAddress> {
    const contractId = assertContractId(input.contractId, "destinationContractId");
    const muxedId = await allocateMuxedId(this.db, input.networkId, contractId);
    const factory = new AddressFactory({ networkId: input.networkId, contractId });
    return factory.generate(muxedId);
  }
}

export {
  decodeMuxedContractAddress,
  encodeMuxedContractAddress,
  isValidContractId,
  isValidMuxedContractAddress,
} from "@muxflow/stellar";
