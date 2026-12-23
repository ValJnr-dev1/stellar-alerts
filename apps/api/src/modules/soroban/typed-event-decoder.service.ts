import {
  ContractSpecRegistry,
  decodeContractEventPayload,
  parseContractSpecV0,
} from '../../../../../packages/shared/src/soroban/contractspec-decoder';

export class TypedEventDecoderService {
  private readonly specCache = new Map<string, ContractSpecRegistry>();

  registerContractWasm(contractId: string, wasm: Uint8Array): ContractSpecRegistry {
    const registry = parseContractSpecV0(wasm);
    this.specCache.set(contractId, registry);
    return registry;
  }

  decodeEvent(params: { contractId: string; topics: unknown[]; data: unknown }) {
    const spec = this.specCache.get(params.contractId);
    return decodeContractEventPayload({
      topics: params.topics,
      data: params.data,
      spec,
    });
  }
}

export const typedEventDecoderService = new TypedEventDecoderService();
