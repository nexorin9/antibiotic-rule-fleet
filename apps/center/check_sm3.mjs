import { sm3 } from "@noble/hashes/sm3";
console.log("sm3 fn:", typeof sm3);
const h = sm3(new Uint8Array([1, 2, 3]));
console.log("sm3 hash:", Buffer.from(h).toString("hex"));

import * as sm2 from "@noble/curves/sm2";
console.log("sm2 exports:", Object.keys(sm2).slice(0, 20));
console.log("sm2 ProjectivePoint:", typeof sm2.ProjectivePoint);

import { secp256r1 } from "@noble/curves/p256";
console.log("secp256r1:", typeof secp256r1);
const pk = secp256r1.keygen();
console.log("p256 pub:", Buffer.from(pk.publicKey).toString("hex").slice(0, 16));
