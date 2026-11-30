import { randomBytes } from "node:crypto";
import { toHex } from "viem";
import type { TakerProof } from "./textile.js";

/**
 * Textile FX "proof of control": the taker signs a short-lived challenge so makers know the wallet
 * named in a firm quote is actually controlled by the caller, not a public address someone pasted.
 *
 * Domain: { name: "Textile Taker Control", version: "1", chainId }
 * Type:   TakerControl { taker: address, chainId: uint256, nonce: bytes32, issuedAt: uint256 }
 *
 * See docs.textilecredit.com/api/v2/authentication.
 */
export interface TypedDataSigner {
  address: string;
  signTypedData(args: {
    domain: { name: string; version: string; chainId: number };
    types: Record<string, { name: string; type: string }[]>;
    primaryType: string;
    message: Record<string, unknown>;
  }): Promise<`0x${string}`>;
}

export async function signTakerControl(signer: TypedDataSigner, chainId: number): Promise<TakerProof> {
  const nonce = toHex(randomBytes(32));
  const issuedAt = Date.now(); // unix milliseconds, not seconds
  const signature = await signer.signTypedData({
    domain: { name: "Textile Taker Control", version: "1", chainId },
    types: {
      TakerControl: [
        { name: "taker", type: "address" },
        { name: "chainId", type: "uint256" },
        { name: "nonce", type: "bytes32" },
        { name: "issuedAt", type: "uint256" },
      ],
    },
    primaryType: "TakerControl",
    message: {
      taker: signer.address,
      chainId: BigInt(chainId),
      nonce,
      issuedAt: BigInt(issuedAt),
    },
  });
  return { nonce, issuedAt, signature };
}
