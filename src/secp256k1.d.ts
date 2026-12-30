declare module "secp256k1" {
  export function publicKeyVerify(publicKey: Uint8Array): boolean;
  export function ecdsaVerify(
    signature: Uint8Array,
    message: Uint8Array,
    publicKey: Uint8Array,
  ): boolean;
  export function ecdsaSign(
    message: Uint8Array,
    privateKey: Uint8Array,
    options?: { data?: Uint8Array },
  ): { signature: Uint8Array; recid: number };
}
