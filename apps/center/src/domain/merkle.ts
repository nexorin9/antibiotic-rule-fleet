/**
 * antibiotic-rule-fleet · 三链审计核心：SM3 流式哈希 + Merkle 树（M5）
 *
 * 设计要点：
 *  - SM3（GB/T 32905-2016）由 sm-crypto 包提供，已知向量验证通过
 *  - 流式哈希 Sm3Stream：用于「上一条 hash + 当前事件 payload → 当前 hash」的链式追加
 *    与已有 signer.ts 中 Sm3Stream 语义一致；本模块独立实现以避免循环依赖
 *  - Merkle 树：标准二叉树（RFC 6962 风格「奇数节点复制最后一个」），逐层向上哈希，
 *    返回根哈希 + 树层级数 + 叶子节点列表（便于 verify）
 *  - 三链合并：audit_root = MerkleCombine(rule_change_root, execution_root, rectification_root)
 *    三条子链根哈希作为叶子节点，进入二级 Merkle 树
 *  - 异常处理：
 *      - 空输入 → 抛 EmptyMerkleInputError
 *      - 非 hex 输入 → 抛 InvalidLeafHashError
 *  - 性能：≥1000 条记录 benchmark 见 apps/center/bench/merkle_bench.ts
 *
 * 与 M5 三链审计的契约：
 *  - appendRuleChange / appendExecution / appendRectification 在 audit.ts 中调用本模块
 *  - computeAuditRoot(threeRoots) 给出飞检报告所需的 audit_root
 *
 * 与 round-002 同源递进：复用 sm-crypto SM3，扩展 Merkle 合并。
 */

// SM3（GB/T 32905-2016）：sm-crypto 0.4.x 是 CJS 包，ESM 下 named import 不稳定；
// 用 createRequire() 拿函数在 vitest 与 tsx 两种环境下都能工作。
import { createRequire } from "node:module";
const _require = createRequire(import.meta.url);
const _smCrypto: { sm3: (input: string) => string } = _require("sm-crypto") as {
  sm3: (input: string) => string;
};
const SM3: (input: string) => string = _smCrypto.sm3;

// ---------------------------------------------------------------------------
// 错误类型
// ---------------------------------------------------------------------------

export class EmptyMerkleInputError extends Error {
  constructor() {
    super("merkle tree requires at least one leaf hash");
    this.name = "EmptyMerkleInputError";
  }
}

export class InvalidLeafHashError extends Error {
  public readonly got: string;
  constructor(leaf: string) {
    super(`invalid leaf hash: expected 64 hex chars, got "${leaf}"`);
    this.name = "InvalidLeafHashError";
    this.got = leaf;
  }
}

// ---------------------------------------------------------------------------
// SM3 小工具（独立于 signer.ts，避免循环依赖）
// ---------------------------------------------------------------------------

/**
 * 流式 SM3 哈希：将多段输入按追加顺序拼接 → SM3 digest。
 *  - 顺序敏感：交换 chunk 顺序得到不同 hash
 *  - 多 chunk：内部按 utf-8 → hex 转换 → 整体 hash
 *
 * 使用场景：链式事件追加
 *   const stream = new Sm3Stream().update(prev_hash).update(event_payload);
 *   const curr_hash = stream.digest();
 */
export class Sm3Stream {
  private chunks: string[] = [];

  update(chunk: string | Uint8Array | Buffer): this {
    let hex: string;
    if (typeof chunk === "string") {
      hex = Buffer.from(chunk, "utf-8").toString("hex");
    } else {
      hex = Buffer.from(chunk).toString("hex");
    }
    this.chunks.push(hex);
    return this;
  }

  digest(): string {
    if (this.chunks.length === 0) {
      // 空输入也允许（等价 SM3("")，但本项目要求至少 1 个 chunk 才返回有意义的 hash）
      return SM3("");
    }
    if (this.chunks.length === 1) {
      return SM3(this.chunks[0]);
    }
    const combined = this.chunks.join("");
    return SM3(combined);
  }

  reset(): this {
    this.chunks = [];
    return this;
  }
}

/** 一次性 SM3 hex digest（UTF-8 字符串或二进制） */
export function sm3Hex(input: string | Uint8Array | Buffer): string {
  if (typeof input === "string") {
    // sm-crypto sm3 接受 UTF-8 字符串
    return SM3(input);
  }
  return SM3(Buffer.from(input).toString("hex"));
}

// ---------------------------------------------------------------------------
// Merkle 树
// ---------------------------------------------------------------------------

/** Merkle 树节点：要么是叶子（hash），要么是内部节点（左右子树 hash 拼接） */
export interface MerkleNode {
  hash: string;
  left?: MerkleNode;
  right?: MerkleNode;
  /** 叶子序号（仅叶子节点有） */
  leafIndex?: number;
}

/** Merkle 树构建结果 */
export interface MerkleTree {
  /** 根哈希（64 hex） */
  root: string;
  /** 树高度（含叶子层） */
  height: number;
  /** 叶子节点列表（按输入顺序） */
  leaves: string[];
  /** 根节点（用于审计回放） */
  rootNode: MerkleNode;
}

/**
 * 验证 hex 字符串是否符合 64 hex chars。
 *  - 空字符串视为非法（避免误把 "" 当叶子）
 */
export function assertHexHash(s: string): void {
  if (!/^[0-9a-fA-F]{64}$/.test(s)) {
    throw new InvalidLeafHashError(s);
  }
}

/**
 * 构建标准二叉 Merkle 树。
 *  - 叶子：外部传入的 hex hash 列表（已 hash 好的事件 / 链根）
 *  - 内部节点：SM3(left + right)
 *  - 奇数处理：与 RFC 6962 一致——最后一个节点复制后向上配对
 *    （例：3 个叶子 → [a, b, c] → 第二层 [SM3(a+b), SM3(c+c)] → 根 SM3(...)）
 *  - 空输入抛 EmptyMerkleInputError
 */
export function buildMerkleTree(leafHashes: string[]): MerkleTree {
  if (!leafHashes || leafHashes.length === 0) {
    throw new EmptyMerkleInputError();
  }
  for (const h of leafHashes) assertHexHash(h);

  let currentLevel: MerkleNode[] = leafHashes.map((h, i) => ({
    hash: h.toLowerCase(),
    leafIndex: i,
  }));

  let height = 1;
  // 递归向上，直到只剩一个根节点
  while (currentLevel.length > 1) {
    const nextLevel: MerkleNode[] = [];
    for (let i = 0; i < currentLevel.length; i += 2) {
      const left = currentLevel[i];
      const right = i + 1 < currentLevel.length ? currentLevel[i + 1] : left;
      const combined = left.hash + right.hash;
      const parentHash = SM3(combined);
      nextLevel.push({
        hash: parentHash.toLowerCase(),
        left,
        right: right === left ? left : right,
      });
    }
    currentLevel = nextLevel;
    height += 1;
  }

  const rootNode = currentLevel[0];
  return {
    root: rootNode.hash,
    height,
    leaves: leafHashes.map((h) => h.toLowerCase()),
    rootNode,
  };
}

/**
 * 计算 Merkle Inclusion Proof（路径 sibling 列表 + direction bits）。
 * 用于审计回放：第三方只需 hash 列表 + path + 目标 hash 即可验证。
 *
 * 返回 null 表示 leafIndex 越界。
 */
export interface MerkleProofStep {
  sibling: string;
  /** true = sibling 在右；false = sibling 在左 */
  right: boolean;
}

export function merkleProof(tree: MerkleTree, leafIndex: number): MerkleProofStep[] | null {
  if (leafIndex < 0 || leafIndex >= tree.leaves.length) return null;

  const path: MerkleProofStep[] = [];
  let currentLevel: MerkleNode[] = tree.leaves.map((h, i) => ({
    hash: h,
    leafIndex: i,
  }));

  let idx = leafIndex;
  while (currentLevel.length > 1) {
    const isRight = idx % 2 === 1;
    const siblingIdx = isRight ? idx - 1 : idx + 1;
    const sibling = siblingIdx < currentLevel.length ? currentLevel[siblingIdx] : currentLevel[idx];

    path.push({ sibling: sibling.hash, right: isRight });

    const nextLevel: MerkleNode[] = [];
    for (let i = 0; i < currentLevel.length; i += 2) {
      const left = currentLevel[i];
      const right = i + 1 < currentLevel.length ? currentLevel[i + 1] : left;
      nextLevel.push({ hash: SM3(left.hash + right.hash), left, right });
    }
    currentLevel = nextLevel;
    idx = Math.floor(idx / 2);
  }

  return path;
}

/**
 * 验证 Merkle Inclusion Proof：从叶子 hash + 路径 → 还原根 hash，与给定的 root 对比。
 */
export function verifyMerkleProof(
  leafHash: string,
  proof: MerkleProofStep[],
  expectedRoot: string,
): boolean {
  let current = leafHash.toLowerCase();
  for (const step of proof) {
    const sib = step.sibling.toLowerCase();
    current = step.right ? SM3(sib + current) : SM3(current + sib);
  }
  return current.toLowerCase() === expectedRoot.toLowerCase();
}

// ---------------------------------------------------------------------------
// 三链根合并：audit_root
// ---------------------------------------------------------------------------

/**
 * 三链根哈希合并为一个 audit_root。
 *  - 输入：三条子链各自根哈希（64 hex）
 *  - 异常：任意一条空/非法 → 抛 EmptyMerkleInputError 或 InvalidLeafHashError
 *  - 若三条均为已知：「规则变更根 / 执行链根 / 整改链根」顺序固定，便于审计回放
 */
export interface ThreeChainRoots {
  rule_change_root: string;
  execution_root: string;
  rectification_root: string;
}

export interface AuditRoot {
  audit_root: string;
  three_chain_merkle_tree: MerkleTree;
}

export function computeAuditRoot(roots: ThreeChainRoots): AuditRoot {
  const leaves = [roots.rule_change_root, roots.execution_root, roots.rectification_root];
  const tree = buildMerkleTree(leaves);
  return {
    audit_root: tree.root,
    three_chain_merkle_tree: tree,
  };
}