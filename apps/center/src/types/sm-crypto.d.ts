/**
 * sm-crypto 模块的类型声明（无官方 @types/sm-crypto）。
 * 仅覆盖本项目用到的 API：sm3() / sm2.generateKeyPairHex / doSignature / doVerifySignature / getPublicKeyFromPrivateKey。
 */

declare module "sm-crypto" {
  export interface Sm2KeyPairHex {
    privateKey: string;
    publicKey: string;
  }

  export interface Sm2SignatureOptions {
    hash?: boolean;
    publicKey?: string;
  }

  export const sm2: {
    generateKeyPairHex(): Sm2KeyPairHex;
    compressPublicKeyHex(publicKey: string): string;
    comparePublicKeyHex(pubKey1: string, pubKey2: string): boolean;
    doEncrypt(msg: string, publicKey: string, options?: { hash?: boolean }): string;
    doDecrypt(encryptData: string, privateKey: string, options?: { hash?: boolean }): string;
    doSignature(msg: string, privateKey: string, options?: Sm2SignatureOptions): string;
    doVerifySignature(
      msg: string,
      signature: string,
      publicKey: string,
      options?: Sm2SignatureOptions,
    ): boolean;
    getPublicKeyFromPrivateKey(privateKey: string): string;
    verifyPublicKey(publicKey: string): boolean;
    getPoint(publicKey: string): unknown;
  };

  export function sm3(
    msg: string | Uint8Array | Buffer,
    options?: { outputType?: "hex" },
  ): string;

  const _default: {
    sm2: typeof sm2;
    sm3: typeof sm3;
  };
  export default _default;
}