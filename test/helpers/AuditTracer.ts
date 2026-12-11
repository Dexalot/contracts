import fs from "fs";
import path from "path";
import { expect } from "chai";
import { ethers } from "hardhat";
import { BigNumber, Contract, ContractReceipt, ContractTransaction } from "ethers";

/**
 * Automated State-Delta, Event & Global Protocol Invariant Audit Tracer for Dexalot Yield & Portfolio Tests.
 *
 * Environment flags:
 *   AUDIT_TRACE=true   Prints formatted state-delta boxes + global afterEach summaries to stdout AND appends
 *                      JSONL + Markdown report (`coverage/audit-trace.jsonl` and `coverage/audit-trace.md`).
 *   TEST_DEBUG=true    Also enables console box output (compatible with existing test suites).
 *   AUDIT_STRICT=false Set to "false" to log invariant warnings without failing `expect(...)` (defaults to true).
 *
 * Example run:
 *   AUDIT_TRACE=true npx hardhat test test/TestPortfolioMain.ts test/TestBaseYieldAdapter.ts
 */

export interface AuditAssetContext {
    /** Human-readable label for the suite/test (optional) */
    suite?: string;
    /** Host-chain PortfolioMain instance */
    portfolioMain: Contract;
    /** Optional Subnet PortfolioSub instance */
    portfolioSub?: Contract;
    /** Optional InventoryManager instance (for multi-chain host symbolId tracking) */
    inventoryManager?: Contract;
    /** Optional active YieldAdapter instance (`AvalancheYieldAdapter`, `AaveYieldAdapter`) */
    yieldAdapter?: Contract;
    /** Host-chain bytes32 symbol (e.g., `AVAX`, `WETH`, `USDt`, `USDT`) */
    hostSymbol: string;
    /** Subnet bytes32 symbol if different from `hostSymbol` (defaults to `hostSymbol`) */
    subSymbol?: string;
    /** Optional InventoryManager bytes32 symbolId (e.g., `Utils.fromUtf8("USDt" + chainListOrgId)`) */
    symbolId?: string;
    /** Underlying ERC-20 address on host chain, or `ethers.constants.AddressZero` for native gas token */
    underlyingAddress?: string;
    /** Optional wrapped native ERC-20 address (e.g., `WAVAX` when native AVAX routes to Aave V4) */
    wrappedNativeAddress?: string;
    /** Host-chain token decimals (defaults to 18) */
    decimals?: number;
    /** Subnet L1 decimals (defaults to `decimals`) */
    l1Decimals?: number;
    /** Optional trader wallet address to track wallet & subnet balances */
    trader?: string;
    /** Extra labeled or unlabeled contracts whose events should be decoded if a tx receipt is returned */
    extraEventContracts?: Array<Contract | { label: string; contract: Contract }>;
    /**
     * When true, skips strict `backing == subTotal` and `principal <= underlying` checks (useful in synthetic
     * storage-manipulation tests where mock slots or balances are mutated via `hardhat_setStorageAt`).
     */
    allowSyntheticBackingDrift?: boolean;
}

export interface GlobalInvariantDeployment {
    /** Optional chain / deployment tag (e.g., `"AVAX"`, `"ARB"`, `"BASE"`) */
    label?: string;
    /** Host-chain PortfolioMain instance */
    portfolioMain: Contract;
    /** Optional Subnet PortfolioSub instance */
    portfolioSub?: Contract;
    /** Optional InventoryManager instance (multi-chain setups) */
    inventoryManager?: Contract;
    /** Optional explicit YieldAdapter instance (auto-resolved from `portfolioMain.yieldAdapter()` if omitted) */
    yieldAdapter?: Contract;
    /** Optional host chainListOrgId (used to construct `symbolId` when `inventoryManager` is supplied) */
    chainListOrgId?: number;
    /**
     * When true, downgrades backing/principal-deficit checks to soft notices for synthetic storage-patching tests
     * while STILL strictly enforcing Zero Stranded Adapter Balance, Allowance Hygiene, and Share-Registry Sync.
     */
    allowSyntheticBackingDrift?: boolean;
    /** Optional token addresses intentionally donated directly to the adapter in `sweepToken` tests */
    allowStrandedTokens?: string[];
}

export interface GlobalInvariantResult {
    deploymentLabel: string;
    checkedSymbols: string[];
    hardViolations: string[];
    softNotices: string[];
}

export interface StateSnapshot {
    timestamp: number;
    blockNumber: number;
    pmTotalBal: BigNumber;
    pmFees: BigNumber;
    pmUserIdle: BigNumber;
    yieldStakeBps: number;
    adapterPrincipalStaked: BigNumber;
    adapterTotalUnderlying: BigNumber;
    adapterAccruedYield: BigNumber;
    adapterIdleUnderlying: BigNumber;
    adapterIdleWrapped: BigNumber;
    poolAvailableLiquidity: BigNumber;
    poolLiquidityReverted: boolean;
    hostTotalBacking: BigNumber; // pmUserIdle + adapterPrincipalStaked
    subTokenTotal: BigNumber;    // scaled to host decimals
    inventoryBal: BigNumber;     // scaled to host decimals (if inventoryManager + symbolId provided)
    traderHostBal: BigNumber;
    traderSubTotal: BigNumber;   // scaled to host decimals
    traderSubAvail: BigNumber;   // scaled to host decimals
}

export interface DecodedAuditEvent {
    contractLabel: string;
    address: string;
    event: string;
    args: Record<string, string>;
}

export interface AuditStepRecord {
    stepLabel: string;
    txHash?: string;
    gasUsed?: string;
    reverted: boolean;
    revertReason?: string;
    decimals: number;
    hostSymbolUtf8: string;
    before: StateSnapshot;
    after: StateSnapshot;
    events: DecodedAuditEvent[];
    warnings: string[];
    invariantsPassed: boolean;
}

const TRACE_ENABLED =
    process.env.AUDIT_TRACE === "true" ||
    process.env.AUDIT_TRACE === "1" ||
    process.env.TEST_DEBUG === "true" ||
    process.env.DEBUG === "1";

const STRICT_INVARIANTS = process.env.AUDIT_STRICT !== "false";

const OUT_DIR = path.resolve(process.cwd(), "coverage");
const JSONL_PATH = path.join(OUT_DIR, "audit-trace.jsonl");
const MD_PATH = path.join(OUT_DIR, "audit-trace.md");

let sessionInitialized = false;
let currentSyntheticOverride = false;
const currentAllowedStranded = new Set<string>();

/**
 * Call inside any synthetic storage-manipulation `it(...)` test (`hardhat_setStorageAt` / `hardhat_setBalance` /
 * direct `processXFerPayload` without Subnet burn) so the global `afterEach` hook treats synthetic backing/principal
 * drift as an informational notice instead of a test failure — automatically reset before/after every test!
 */
export function markSyntheticDriftTest(allowStrandedTokenAddresses: string[] = []): void {
    currentSyntheticOverride = true;
    for (const addr of allowStrandedTokenAddresses) {
        if (addr) currentAllowedStranded.add(addr.toLowerCase());
    }
}

function resetPerTestOverrides(): void {
    currentSyntheticOverride = false;
    currentAllowedStranded.clear();
}

function ensureOutputFiles() {
    if (sessionInitialized || !TRACE_ENABLED) return;
    sessionInitialized = true;
    fs.mkdirSync(OUT_DIR, { recursive: true });
    if (process.env.AUDIT_APPEND !== "true") {
        fs.writeFileSync(JSONL_PATH, "", "utf8");
        fs.writeFileSync(
            MD_PATH,
            `# Dexalot Automated State-Delta & Global Invariant Audit Trace\n\nGenerated: ${new Date().toISOString()}\n\n`,
            "utf8"
        );
    }
}

const PORTFOLIO_TX_NAMES: Record<string, string> = {
    "0": "WITHDRAW",
    "1": "DEPOSIT",
    "2": "EXECUTION",
    "3": "INCREASEAVAIL",
    "4": "DECREASEAVAIL",
    "5": "IXFERSENT",
    "6": "IXFERREC",
    "7": "RECOVERFUNDS",
    "8": "ADDGAS",
    "9": "REMOVEGAS",
    "10": "AUTOFILL",
    "11": "CCTRADE",
    "12": "CONVERTFROM",
    "13": "CONVERTTO",
};

/**
 * Matches `UtilsLibrary.maxRoundingDust(decimals)` in Solidity:
 *   decimals > 7 ? 10 ** (decimals - 7) : 10
 */
export function maxRoundingDust(decimals: number): BigNumber {
    if (decimals > 8) return BigNumber.from(10).pow(decimals - 7);
    if (decimals === 8) return BigNumber.from(2);
    return BigNumber.from(10);
}

function scaleToHostDecimals(amount: BigNumber, fromDec: number, toDec: number): BigNumber {
    if (fromDec === toDec) return amount;
    if (fromDec < toDec) return amount.mul(BigNumber.from(10).pow(toDec - fromDec));
    return amount.div(BigNumber.from(10).pow(fromDec - toDec));
}

function bytes32ToUtf8Safe(hex: string): string {
    try {
        const clean = ethers.utils.parseBytes32String(hex);
        return clean || hex;
    } catch {
        return hex;
    }
}

function shortAddr(addr: string): string {
    if (!addr || addr === ethers.constants.AddressZero) return "0x0 (Native)";
    if (addr.length === 42 && addr.startsWith("0x")) {
        return `${addr.slice(0, 6)}..${addr.slice(-4)}`;
    }
    return addr;
}

/**
 * Polish #2: Compact decimal formatting — trims redundant `.0` and omits `(0 raw)` noise when zero,
 * and formats human-readable event quantities alongside token decimals.
 */
function fmtCompact(val: BigNumber, decimals: number): string {
    if (val.isZero()) return "0";
    const formatted = ethers.utils.formatUnits(val, decimals).replace(/\.0$/, "");
    return `${formatted} (${val.toString()} raw)`;
}

function fmtDelta(val: BigNumber, decimals: number): string {
    if (val.isZero()) return "0";
    const sign = val.isNegative() ? "-" : "+";
    const formatted = ethers.utils.formatUnits(val.abs(), decimals).replace(/\.0$/, "");
    return `${sign}${formatted}`;
}

async function getAssetBalance(tokenAddr: string, account: string): Promise<BigNumber> {
    if (!account || account === ethers.constants.AddressZero) return BigNumber.from(0);
    if (!tokenAddr || tokenAddr === ethers.constants.AddressZero) {
        return ethers.provider.getBalance(account);
    }
    const erc20 = await ethers.getContractAt(
        ["function balanceOf(address) view returns (uint256)"],
        tokenAddr
    );
    return erc20.balanceOf(account);
}

async function getErc20Allowance(tokenAddr: string, ownerAddr: string, spenderAddr: string): Promise<BigNumber> {
    if (
        !tokenAddr ||
        tokenAddr === ethers.constants.AddressZero ||
        !ownerAddr ||
        ownerAddr === ethers.constants.AddressZero ||
        !spenderAddr ||
        spenderAddr === ethers.constants.AddressZero
    ) {
        return BigNumber.from(0);
    }
    const erc20 = await ethers.getContractAt(
        ["function allowance(address,address) view returns (uint256)"],
        tokenAddr
    );
    return erc20.allowance(ownerAddr, spenderAddr);
}

/**
 * Captures a complete read-only point-in-time snapshot across PortfolioMain, YieldAdapter, Lending Pool, and Subnet.
 */
export async function captureStateSnapshot(ctx: AuditAssetContext): Promise<StateSnapshot> {
    const decimals = ctx.decimals ?? 18;
    const l1Decimals = ctx.l1Decimals ?? decimals;
    const subSymbol = ctx.subSymbol ?? ctx.hostSymbol;
    const pmAddr = ctx.portfolioMain.address;

    const tokenDetails = await ctx.portfolioMain.getTokenDetails(ctx.hostSymbol);
    const underlyingAddr =
        ctx.underlyingAddress ??
        (tokenDetails && tokenDetails.symbol !== ethers.constants.HashZero
            ? tokenDetails.tokenAddress
            : ethers.constants.AddressZero);
    const yieldStakeBps: number = tokenDetails ? Number(tokenDetails.yieldStakeBps ?? 0) : 0;

    const block = await ethers.provider.getBlock("latest");
    const pmTotalBal = await getAssetBalance(underlyingAddr, pmAddr);
    const pmFees: BigNumber = await ctx.portfolioMain.bridgeFeeCollected(ctx.hostSymbol);
    const pmUserIdle = pmTotalBal.gt(pmFees) ? pmTotalBal.sub(pmFees) : BigNumber.from(0);

    let adapterPrincipalStaked = BigNumber.from(0);
    let adapterTotalUnderlying = BigNumber.from(0);
    let adapterIdleUnderlying = BigNumber.from(0);
    let adapterIdleWrapped = BigNumber.from(0);
    let poolAvailableLiquidity = BigNumber.from(0);
    let poolLiquidityReverted = false;

    const activeAdapterAddr: string = await ctx.portfolioMain.yieldAdapter();
    const adapter =
        ctx.yieldAdapter ??
        (activeAdapterAddr !== ethers.constants.AddressZero
            ? await ethers.getContractAt("IYieldAdapter", activeAdapterAddr)
            : undefined);

    if (adapter && adapter.address !== ethers.constants.AddressZero) {
        adapterPrincipalStaked = await adapter.principalStaked(underlyingAddr);
        try {
            adapterTotalUnderlying = await adapter.callStatic.getTotalUnderlying(underlyingAddr);
        } catch {
            adapterTotalUnderlying = BigNumber.from(0);
        }
        try {
            poolAvailableLiquidity = await adapter.getAvailableLiquidity(underlyingAddr);
        } catch {
            poolAvailableLiquidity = BigNumber.from(0);
            poolLiquidityReverted = true;
        }
        adapterIdleUnderlying = await getAssetBalance(underlyingAddr, adapter.address);
        if (ctx.wrappedNativeAddress && ctx.wrappedNativeAddress !== ethers.constants.AddressZero) {
            adapterIdleWrapped = await getAssetBalance(ctx.wrappedNativeAddress, adapter.address);
        }
    }

    const adapterAccruedYield = adapterTotalUnderlying.gt(adapterPrincipalStaked)
        ? adapterTotalUnderlying.sub(adapterPrincipalStaked)
        : BigNumber.from(0);

    const hostTotalBacking = pmUserIdle.add(adapterPrincipalStaked);

    let subTokenTotal = BigNumber.from(0);
    let traderSubTotal = BigNumber.from(0);
    let traderSubAvail = BigNumber.from(0);

    if (ctx.portfolioSub) {
        const rawSubTotal: BigNumber = await ctx.portfolioSub.tokenTotals(subSymbol);
        subTokenTotal = scaleToHostDecimals(rawSubTotal, l1Decimals, decimals);
        if (ctx.trader) {
            const bal = await ctx.portfolioSub.getBalance(ctx.trader, subSymbol);
            traderSubTotal = scaleToHostDecimals(bal.total, l1Decimals, decimals);
            traderSubAvail = scaleToHostDecimals(bal.available, l1Decimals, decimals);
        }
    }

    let inventoryBal = BigNumber.from(0);
    if (ctx.inventoryManager && ctx.symbolId) {
        const rawInv: BigNumber = await ctx.inventoryManager.get(subSymbol, ctx.symbolId);
        inventoryBal = scaleToHostDecimals(rawInv, l1Decimals, decimals);
    }

    const traderHostBal = ctx.trader ? await getAssetBalance(underlyingAddr, ctx.trader) : BigNumber.from(0);

    return {
        timestamp: block.timestamp,
        blockNumber: block.number,
        pmTotalBal,
        pmFees,
        pmUserIdle,
        yieldStakeBps,
        adapterPrincipalStaked,
        adapterTotalUnderlying,
        adapterAccruedYield,
        adapterIdleUnderlying,
        adapterIdleWrapped,
        poolAvailableLiquidity,
        poolLiquidityReverted,
        hostTotalBacking,
        subTokenTotal,
        inventoryBal,
        traderHostBal,
        traderSubTotal,
        traderSubAvail,
    };
}

/**
 * Polish #1 & #2: Explicit contract labels (`PM`, `PSub`, `Adapter`, `InvMgr`) + decoded enum names (`DEPOSIT` / `WITHDRAW`),
 * compact addresses (`0x90F7..b906`), and human-scaled quantities (`100` instead of `100000000000000000000`).
 */
function decodeReceiptEvents(
    receipt: ContractReceipt | undefined,
    labeledContracts: Array<{ label: string; contract: Contract }>,
    decimals: number,
    l1Decimals: number
): DecodedAuditEvent[] {
    if (!receipt || !receipt.logs) return [];
    const byAddr = new Map<string, { label: string; contract: Contract }>();
    for (const item of labeledContracts) {
        if (item.contract && item.contract.address) {
            byAddr.set(item.contract.address.toLowerCase(), item);
        }
    }

    const quantityFields = new Set([
        "quantity",
        "feeCharged",
        "total",
        "available",
        "amount",
        "newPrincipalStaked",
        "yieldAmount",
        "cumulativeYield",
        "oldPrincipal",
        "newPrincipal",
    ]);

    const out: DecodedAuditEvent[] = [];
    for (const log of receipt.logs) {
        const entry = byAddr.get(log.address.toLowerCase());
        if (!entry) continue;
        try {
            const parsed = entry.contract.interface.parseLog(log);
            const evDecimals = entry.label === "PSub" ? l1Decimals : decimals;
            const cleanArgs: Record<string, string> = {};

            parsed.eventFragment.inputs.forEach((inp, idx) => {
                const rawVal = parsed.args[idx];
                const key = inp.name || `arg${idx}`;
                if (parsed.name === "PortfolioUpdated" && key === "transaction") {
                    const txCode = String(rawVal);
                    cleanArgs[key] = PORTFOLIO_TX_NAMES[txCode] ?? txCode;
                } else if (BigNumber.isBigNumber(rawVal)) {
                    if (quantityFields.has(key)) {
                        cleanArgs[key] = rawVal.isZero()
                            ? "0"
                            : ethers.utils.formatUnits(rawVal, evDecimals).replace(/\.0$/, "");
                    } else {
                        cleanArgs[key] = rawVal.toString();
                    }
                } else if (typeof rawVal === "string" && inp.type === "bytes32") {
                    cleanArgs[key] = bytes32ToUtf8Safe(rawVal);
                } else if (typeof rawVal === "string" && inp.type === "address") {
                    cleanArgs[key] = shortAddr(rawVal);
                } else {
                    cleanArgs[key] = String(rawVal);
                }
            });

            // Omit redundant `walletOther` / zero `total`/`available` on PM PortfolioUpdated for concise logs
            if (parsed.name === "PortfolioUpdated") {
                if (cleanArgs.walletOther === cleanArgs.wallet) delete cleanArgs.walletOther;
                if (entry.label === "PM" && cleanArgs.total === "0" && cleanArgs.available === "0") {
                    delete cleanArgs.total;
                    delete cleanArgs.available;
                }
            }

            out.push({
                contractLabel: entry.label,
                address: log.address,
                event: parsed.name,
                args: cleanArgs,
            });
        } catch {
            // Unrecognized log from proxy admin or ERC20; ignore
        }
    }
    return out;
}

/**
 * Evaluates core Vault-Buffer & YieldAdapter invariants on a post-step snapshot and returns any warnings/violations.
 */
export function checkYieldInvariants(
    ctx: AuditAssetContext,
    snap: StateSnapshot,
    events: DecodedAuditEvent[] = []
): string[] {
    const decimals = ctx.decimals ?? 18;
    const maxDust = maxRoundingDust(decimals);
    const allowDrift = Boolean(ctx.allowSyntheticBackingDrift || currentSyntheticOverride);
    const warnings: string[] = [];

    // 1. Adapter must never hold stranded idle underlying or wrapped native at rest
    const underlyingKey = (ctx.underlyingAddress ?? ethers.constants.AddressZero).toLowerCase();
    if (snap.adapterIdleUnderlying.gt(0) && !allowDrift && !currentAllowedStranded.has(underlyingKey)) {
        warnings.push(
            `INVARIANT_STRANDED_ADAPTER_UNDERLYING: adapter holds ${snap.adapterIdleUnderlying.toString()} raw idle underlying at rest`
        );
    }
    if (snap.adapterIdleWrapped.gt(0) && !allowDrift) {
        warnings.push(
            `INVARIANT_STRANDED_ADAPTER_WRAPPED: adapter holds ${snap.adapterIdleWrapped.toString()} raw wrapped native at rest`
        );
    }

    // 2. Principal vs. actual lending-pool underlying drift
    if (snap.adapterPrincipalStaked.gt(snap.adapterTotalUnderlying)) {
        const shortfall = snap.adapterPrincipalStaked.sub(snap.adapterTotalUnderlying);
        if (shortfall.gt(maxDust)) {
            const prefix = allowDrift ? "NOTICE_SYNTHETIC_PRINCIPAL_DEFICIT" : "INVARIANT_UNMASKED_PRINCIPAL_DEFICIT";
            warnings.push(
                `${prefix}: principalStaked (${snap.adapterPrincipalStaked.toString()}) > totalUnderlying (${snap.adapterTotalUnderlying.toString()}) by ${shortfall.toString()} (> maxDust ${maxDust.toString()})`
            );
        }
    }

    // 3. Host-chain backing vs InventoryManager / Subnet total
    if (ctx.inventoryManager && ctx.symbolId) {
        const diff = snap.inventoryBal.sub(snap.hostTotalBacking);
        if (diff.gt(maxDust)) {
            const prefix = allowDrift
                ? "NOTICE_SYNTHETIC_INVENTORY_DRIFT"
                : "INVARIANT_HOST_INVENTORY_UNDERBACKED";
            warnings.push(
                `${prefix}: inventory (${snap.inventoryBal.toString()}) > hostBacking (${snap.hostTotalBacking.toString()}) by ${diff.toString()} (> maxDust ${maxDust.toString()})`
            );
        }
    } else if (ctx.portfolioSub && (!ctx.subSymbol || ctx.subSymbol === ctx.hostSymbol)) {
        const diff = snap.subTokenTotal.sub(snap.hostTotalBacking);
        if (diff.gt(maxDust)) {
            const prefix = allowDrift ? "NOTICE_SYNTHETIC_SUBNET_DRIFT" : "INVARIANT_SUBNET_UNDERBACKED";
            warnings.push(
                `${prefix}: subTokenTotal (${snap.subTokenTotal.toString()}) > hostBacking (${snap.hostTotalBacking.toString()}) by ${diff.toString()} (> maxDust ${maxDust.toString()})`
            );
        }
    }

    // 4. Flag synthetic `getAvailableLiquidity` reverts during snapshot probing
    if (snap.poolLiquidityReverted) {
        warnings.push(`NOTICE_POOL_LIQ_REVERTED: yieldAdapter.getAvailableLiquidity() reverted during snapshot probe`);
    }

    return warnings;
}

function serializeSnapshot(s: StateSnapshot): Record<string, any> {
    return {
        blockNumber: s.blockNumber,
        timestamp: s.timestamp,
        pmTotalBal: s.pmTotalBal.toString(),
        pmFees: s.pmFees.toString(),
        pmUserIdle: s.pmUserIdle.toString(),
        yieldStakeBps: s.yieldStakeBps,
        adapterPrincipalStaked: s.adapterPrincipalStaked.toString(),
        adapterTotalUnderlying: s.adapterTotalUnderlying.toString(),
        adapterAccruedYield: s.adapterAccruedYield.toString(),
        adapterIdleUnderlying: s.adapterIdleUnderlying.toString(),
        poolAvailableLiquidity: s.poolAvailableLiquidity.toString(),
        poolLiquidityReverted: s.poolLiquidityReverted,
        hostTotalBacking: s.hostTotalBacking.toString(),
        subTokenTotal: s.subTokenTotal.toString(),
        inventoryBal: s.inventoryBal.toString(),
        traderHostBal: s.traderHostBal.toString(),
        traderSubTotal: s.traderSubTotal.toString(),
    };
}

function formatBoxAndMarkdown(record: AuditStepRecord, ctx: AuditAssetContext): { box: string; md: string } {
    const d = record.decimals;
    const b = record.before;
    const a = record.after;

    const dPmIdle = a.pmUserIdle.sub(b.pmUserIdle);
    const dFees = a.pmFees.sub(b.pmFees);
    const dStaked = a.adapterPrincipalStaked.sub(b.adapterPrincipalStaked);
    const dUnderlying = a.adapterTotalUnderlying.sub(b.adapterTotalUnderlying);
    const dPoolLiq = a.poolAvailableLiquidity.sub(b.poolAvailableLiquidity);
    const dBacking = a.hostTotalBacking.sub(b.hostTotalBacking);
    const dSubTotal = a.subTokenTotal.sub(b.subTokenTotal);
    const dTraderHost = a.traderHostBal.sub(b.traderHostBal);

    const statusTag = record.reverted
        ? `REVERTED (${record.revertReason || "revert"})`
        : record.invariantsPassed
        ? "PASS"
        : "INVARIANT_FAIL";

    const evSummary =
        record.events.length === 0
            ? "(none)"
            : record.events
                  .map(
                      (e) =>
                          `${e.contractLabel}.${e.event}(${Object.entries(e.args)
                              .map(([k, v]) => `${k}=${v}`)
                              .join(", ")})`
                  )
                  .join(" -> ");

    const lines: string[] = [
        `┌─ [AUDIT] ${record.stepLabel} [${record.hostSymbolUtf8}] :: ${statusTag}${
            record.gasUsed ? ` (gas: ${record.gasUsed})` : ""
        }`,
        `│ Events      : ${evSummary}`,
        `│ PM UserIdle : ${fmtCompact(b.pmUserIdle, d)} -> ${fmtCompact(a.pmUserIdle, d)} [Δ ${fmtDelta(dPmIdle, d)}]${
            !b.pmFees.isZero() || !a.pmFees.isZero()
                ? ` | Fees: ${fmtCompact(b.pmFees, d)} -> ${fmtCompact(a.pmFees, d)} [Δ ${fmtDelta(dFees, d)}]`
                : ""
        }`,
        `│ Staked      : ${fmtCompact(b.adapterPrincipalStaked, d)} -> ${fmtCompact(a.adapterPrincipalStaked, d)} [Δ ${fmtDelta(dStaked, d)}] (bps=${a.yieldStakeBps})`,
        `│ Underlying  : ${fmtCompact(b.adapterTotalUnderlying, d)} -> ${fmtCompact(a.adapterTotalUnderlying, d)} [Δ ${fmtDelta(dUnderlying, d)}] | PoolLiq: ${fmtCompact(a.poolAvailableLiquidity, d)} [Δ ${fmtDelta(dPoolLiq, d)}]`,
        `│ HostBacking : ${fmtCompact(b.hostTotalBacking, d)} -> ${fmtCompact(a.hostTotalBacking, d)} [Δ ${fmtDelta(dBacking, d)}]${
            ctx.portfolioSub
                ? ` | SubTotal: ${fmtCompact(a.subTokenTotal, d)} [Δ ${fmtDelta(dSubTotal, d)}]`
                : ""
        }`,
    ];

    if (ctx.trader) {
        lines.push(
            `│ TraderBal   : Host Δ ${fmtDelta(dTraderHost, d)}${
                ctx.portfolioSub ? ` | SubTotal: ${fmtCompact(a.traderSubTotal, d)}` : ""
            }`
        );
    }

    for (const w of record.warnings) {
        lines.push(`│ ! Flag      : ${w}`);
    }
    lines.push(`└${"─".repeat(94)}`);

    const mdLines: string[] = [
        `### ${record.stepLabel} (\`${record.hostSymbolUtf8}\`) — **${statusTag}**${
            record.gasUsed ? ` · Gas: \`${record.gasUsed}\`` : ""
        }`,
        ``,
        `- **Events:** ${
            record.events.length
                ? record.events.map((e) => `\`${e.contractLabel}.${e.event}(${JSON.stringify(e.args)})\``).join(" → ")
                : "_none_"
        }`,
        ...(record.reverted ? [`- **Revert Reason:** \`${record.revertReason}\``] : []),
        ...(record.warnings.length ? [`- **Flags / Notices:** ${record.warnings.map((w) => `\`${w}\``).join("; ")}`] : []),
        ``,
        `| Metric | Before | After | Delta (Δ) |`,
        `| :--- | ---: | ---: | ---: |`,
        `| PM User Idle | \`${fmtCompact(b.pmUserIdle, d)}\` | \`${fmtCompact(a.pmUserIdle, d)}\` | \`${fmtDelta(dPmIdle, d)}\` |`,
        `| PM Bridge Fees | \`${fmtCompact(b.pmFees, d)}\` | \`${fmtCompact(a.pmFees, d)}\` | \`${fmtDelta(dFees, d)}\` |`,
        `| Adapter Principal Staked | \`${fmtCompact(b.adapterPrincipalStaked, d)}\` | \`${fmtCompact(a.adapterPrincipalStaked, d)}\` | \`${fmtDelta(dStaked, d)}\` |`,
        `| Adapter Total Underlying | \`${fmtCompact(b.adapterTotalUnderlying, d)}\` | \`${fmtCompact(a.adapterTotalUnderlying, d)}\` | \`${fmtDelta(dUnderlying, d)}\` |`,
        `| Pool Available Liquidity | \`${fmtCompact(b.poolAvailableLiquidity, d)}\` | \`${fmtCompact(a.poolAvailableLiquidity, d)}\` | \`${fmtDelta(dPoolLiq, d)}\` |`,
        `| Host Backing (\`Idle + Staked\`) | \`${fmtCompact(b.hostTotalBacking, d)}\` | \`${fmtCompact(a.hostTotalBacking, d)}\` | \`${fmtDelta(dBacking, d)}\` |`,
        ...(ctx.portfolioSub
            ? [
                  `| Subnet \`tokenTotals\` | \`${fmtCompact(b.subTokenTotal, d)}\` | \`${fmtCompact(a.subTokenTotal, d)}\` | \`${fmtDelta(dSubTotal, d)}\` |`,
              ]
            : []),
        ...(ctx.trader
            ? [
                  `| Trader Host Wallet | \`${fmtCompact(b.traderHostBal, d)}\` | \`${fmtCompact(a.traderHostBal, d)}\` | \`${fmtDelta(dTraderHost, d)}\` |`,
              ]
            : []),
        ``,
    ];

    return { box: lines.join("\n"), md: mdLines.join("\n") + "\n" };
}

/**
 * Wraps any async test action, captures before/after state snapshots, decodes labeled events,
 * verifies Vault-Buffer conservation invariants, and writes structured logs when `AUDIT_TRACE=true`.
 */
export async function auditStep<T>(
    stepLabel: string,
    ctx: AuditAssetContext,
    action: () => Promise<T>
): Promise<T> {
    // Fast-path: when AUDIT_TRACE and TEST_DEBUG are off (e.g., `yarn coverage` or normal CI),
    // execute `action()` directly with zero extra RPC overhead while `afterEach` still enforces all invariants.
    if (!TRACE_ENABLED) {
        return action();
    }
    ensureOutputFiles();
    const decimals = ctx.decimals ?? 18;
    const l1Decimals = ctx.l1Decimals ?? decimals;
    const hostSymbolUtf8 = bytes32ToUtf8Safe(ctx.hostSymbol);

    const before = await captureStateSnapshot(ctx);

    let result!: T;
    let receipt: ContractReceipt | undefined;
    let reverted = false;
    let revertReason: string | undefined;
    let caughtError: unknown;

    try {
        result = await action();
        const maybeTx = result as unknown as Partial<ContractTransaction & ContractReceipt>;
        if (maybeTx && typeof maybeTx.wait === "function") {
            receipt = await maybeTx.wait();
        } else if (maybeTx && Array.isArray(maybeTx.logs) && maybeTx.transactionHash) {
            receipt = maybeTx as ContractReceipt;
        }
    } catch (err: any) {
        reverted = true;
        revertReason = err?.errorName || err?.reason || err?.message || String(err);
        caughtError = err;
    }

    const after = await captureStateSnapshot(ctx);

    const labeledTargets: Array<{ label: string; contract: Contract }> = [
        { label: "PM", contract: ctx.portfolioMain },
        ...(ctx.portfolioSub ? [{ label: "PSub", contract: ctx.portfolioSub }] : []),
        ...(ctx.yieldAdapter ? [{ label: "Adapter", contract: ctx.yieldAdapter }] : []),
        ...(ctx.inventoryManager ? [{ label: "InvMgr", contract: ctx.inventoryManager }] : []),
        ...(ctx.extraEventContracts ?? []).map((item, i) =>
            "contract" in item && "label" in item
                ? item
                : { label: `Extra${i + 1}`, contract: item as Contract }
        ),
    ];

    const events = decodeReceiptEvents(receipt, labeledTargets, decimals, l1Decimals);
    const warnings = checkYieldInvariants(ctx, after, events);
    const hardViolations = warnings.filter((w) => w.startsWith("INVARIANT_"));

    const record: AuditStepRecord = {
        stepLabel,
        txHash: receipt?.transactionHash,
        gasUsed: receipt?.gasUsed?.toString(),
        reverted,
        revertReason,
        decimals,
        hostSymbolUtf8,
        before,
        after,
        events,
        warnings,
        invariantsPassed: hardViolations.length === 0,
    };

    if (TRACE_ENABLED) {
        const { box, md } = formatBoxAndMarkdown(record, ctx);
        console.log(box);
        fs.appendFileSync(
            JSONL_PATH,
            JSON.stringify({
                ...record,
                before: serializeSnapshot(before),
                after: serializeSnapshot(after),
            }) + "\n",
            "utf8"
        );
        fs.appendFileSync(MD_PATH, md, "utf8");
    }

    if (caughtError !== undefined) {
        throw caughtError;
    }

    if (STRICT_INVARIANTS && hardViolations.length > 0) {
        expect.fail(`[AuditTracer] ${stepLabel} violated protocol invariant(s):\n  - ${hardViolations.join("\n  - ")}`);
    }

    return result;
}

/**
 * Standalone post-condition invariant assertion for a single asset context.
 */
export async function assertYieldInvariants(ctx: AuditAssetContext, label = "Post-Test Invariant Check"): Promise<void> {
    const snap = await captureStateSnapshot(ctx);
    const warnings = checkYieldInvariants(ctx, snap, []);
    const hardViolations = warnings.filter((w) => w.startsWith("INVARIANT_"));
    if (hardViolations.length > 0) {
        expect.fail(`[AuditTracer] ${label} (${bytes32ToUtf8Safe(ctx.hostSymbol)}):\n  - ${hardViolations.join("\n  - ")}`);
    }
}

// ============================================================================
// Idea #2: Global Protocol Invariant Checker & Mocha `afterEach` Hook
// ============================================================================

async function readAddressArray(contract: Contract, arrayGetterSig: string): Promise<string[]> {
    const reader = new Contract(
        contract.address,
        [`function ${arrayGetterSig}(uint256) view returns (address)`],
        ethers.provider
    );
    const fnName = arrayGetterSig.split("(")[0];
    const items: string[] = [];
    for (let i = 0; i < 64; i++) {
        try {
            const addr: string = await reader[fnName](i);
            items.push(addr);
        } catch {
            break;
        }
    }
    return items;
}

/**
 * Audits all 4 protocol-wide invariants across every token registered in `deployment.portfolioMain`:
 *   1) Solvency / Backing Invariant (`pmUserIdle + principalStaked` vs Subnet `tokenTotals` / `InventoryManager`)
 *   2) Zero Stranded Adapter Balance Invariant (`adapter` holds 0 raw underlying & 0 `WAVAX` at rest)
 *   3) Allowance Hygiene Invariant (`PM -> adapter` == 0 when `yieldStakeBps == 0`, and `adapter -> pool/spoke` == 0 at rest)
 *   4) Share-Registry Sync Invariant (`supportedATokens` / `supportedQiTokens` unique & 1:1 with `isAToken` / `isQiToken`)
 */
export async function verifyGlobalDeploymentInvariants(
    deployment: GlobalInvariantDeployment
): Promise<GlobalInvariantResult> {
    const pm = deployment.portfolioMain;
    const deploymentLabel = deployment.label ?? shortAddr(pm.address);
    const allowDrift = Boolean(deployment.allowSyntheticBackingDrift || currentSyntheticOverride);
    const allowedStranded = new Set([
        ...currentAllowedStranded,
        ...(deployment.allowStrandedTokens ?? []).map((a) => a.toLowerCase()),
    ]);

    const hardViolations: string[] = [];
    const softNotices: string[] = [];
    const checkedSymbols: string[] = [];

    const activeAdapterAddr: string = await pm.yieldAdapter();
    const adapterAddr = deployment.yieldAdapter?.address ?? activeAdapterAddr;
    const hasAdapter = Boolean(adapterAddr && adapterAddr !== ethers.constants.AddressZero);

    // Resolve concrete adapter probing interface (supports BaseYieldAdapter + Aave V3 + Aave V4 + AvalancheYieldAdapter)
    const adapterProbe = hasAdapter
        ? new Contract(
              adapterAddr,
              [
                  "function portfolioMain() view returns (address)",
                  "function principalStaked(address) view returns (uint256)",
                  "function getTotalUnderlying(address) returns (uint256)",
                  "function getAvailableLiquidity(address) view returns (uint256)",
                  "function isTokenSupported(address) view returns (bool)",
                  "function aavePool() view returns (address)",
                  "function tokenToAToken(address) view returns (address)",
                  "function isAToken(address) view returns (bool)",
                  "function tokenMarkets(address) view returns (address spoke, uint256 reserveId, bool enabled)",
                  "function wavax() view returns (address)",
                  "function isQiToken(address) view returns (bool)",
                  "function tokenRoutes(address) view returns (uint8 venue, address target, uint256 reserveId)",
              ],
              ethers.provider
          )
        : undefined;

    // Detect adapter flavor & optional WAVAX / Aave V3 Pool addresses
    let aavePoolAddr = ethers.constants.AddressZero;
    let wavaxAddr = ethers.constants.AddressZero;
    let hasAaveV3Registry = false;
    let hasBenqiRegistry = false;
    let hasTokenRoutes = false;
    let isLegacyAaveV3 = false;
    let isLegacyAaveV4 = false;

    if (adapterProbe) {
        try {
            aavePoolAddr = await adapterProbe.aavePool();
            hasAaveV3Registry = true;
        } catch {}
        try {
            wavaxAddr = await adapterProbe.wavax();
            hasBenqiRegistry = true;
        } catch {}
        try {
            await adapterProbe.tokenRoutes(ethers.constants.AddressZero);
            hasTokenRoutes = true;
        } catch {}
        if (!hasTokenRoutes) {
            if (hasAaveV3Registry) {
                isLegacyAaveV3 = true;
            } else {
                isLegacyAaveV4 = true;
            }
        }

        // Check WAVAX stranded balance on AvalancheYieldAdapter
        if (wavaxAddr !== ethers.constants.AddressZero && !allowedStranded.has(wavaxAddr.toLowerCase())) {
            const strandedWavax = await getAssetBalance(wavaxAddr, adapterAddr);
            if (strandedWavax.gt(0)) {
                hardViolations.push(
                    `[${deploymentLabel}] STRANDED_WAVAX: adapter holds ${strandedWavax.toString()} raw WAVAX at rest`
                );
            }
        }

        // Check Share-Registry Sync Invariant (`supportedATokens` / `supportedQiTokens`)
        if (hasAaveV3Registry) {
            const supportedATokens = await readAddressArray(adapterProbe, "supportedATokens");
            const seen = new Set<string>();
            for (const aTok of supportedATokens) {
                const norm = aTok.toLowerCase();
                if (seen.has(norm)) {
                    hardViolations.push(`[${deploymentLabel}] DUPLICATE_SUPPORTED_ATOKEN: ${aTok}`);
                }
                seen.add(norm);
                const flag: boolean = await adapterProbe.isAToken(aTok);
                if (!flag) {
                    hardViolations.push(
                        `[${deploymentLabel}] ATOKEN_REGISTRY_DESYNC: ${aTok} in supportedATokens[] but isAToken == false`
                    );
                }
            }
        }

        if (hasBenqiRegistry) {
            const supportedQiTokens = await readAddressArray(adapterProbe, "supportedQiTokens");
            const seen = new Set<string>();
            for (const qTok of supportedQiTokens) {
                const norm = qTok.toLowerCase();
                if (seen.has(norm)) {
                    hardViolations.push(`[${deploymentLabel}] DUPLICATE_SUPPORTED_QITOKEN: ${qTok}`);
                }
                seen.add(norm);
                const flag: boolean = await adapterProbe.isQiToken(qTok);
                if (!flag) {
                    hardViolations.push(
                        `[${deploymentLabel}] QITOKEN_REGISTRY_DESYNC: ${qTok} in supportedQiTokens[] but isQiToken == false`
                    );
                }
            }
        }
    }

    // Iterate every registered token in PortfolioMain
    const tokenSymbols: string[] = await pm.getTokenList();
    let linkedAdapterMatchesPm = false;
    if (adapterProbe) {
        try {
            linkedAdapterMatchesPm =
                (await adapterProbe.portfolioMain()).toLowerCase() === pm.address.toLowerCase() &&
                activeAdapterAddr.toLowerCase() === adapterAddr.toLowerCase();
        } catch {
            linkedAdapterMatchesPm = false;
        }
    }

    for (const symBytes32 of tokenSymbols) {
        const symUtf8 = bytes32ToUtf8Safe(symBytes32);
        checkedSymbols.push(symUtf8);

        const details = await pm.getTokenDetails(symBytes32);
        const tokenAddr: string = details.tokenAddress;
        const decimals = Number(details.decimals || 18);
        const l1Decimals = Number(details.l1Decimals || decimals);
        const bps = Number(details.yieldStakeBps || 0);
        const symbolId =
            deployment.inventoryManager && deployment.chainListOrgId !== undefined
                ? ethers.utils.formatBytes32String(`${symUtf8}${deployment.chainListOrgId}`)
                : undefined;

        // 1 & 2. Run per-token snapshot + Solvency + Stranded-Balance checks
        const ctx: AuditAssetContext = {
            portfolioMain: pm,
            portfolioSub: deployment.portfolioSub,
            inventoryManager: deployment.inventoryManager,
            yieldAdapter: adapterProbe,
            hostSymbol: symBytes32,
            subSymbol: details.sourceChainSymbol !== ethers.constants.HashZero ? details.sourceChainSymbol : symBytes32,
            symbolId,
            underlyingAddress: tokenAddr,
            decimals,
            l1Decimals,
            allowSyntheticBackingDrift: allowDrift,
        };

        // Note: on multi-chain setups without `inventoryManager` passed, skip single-chain `subTokenTotal` comparison
        // when `sourceChainSymbol` is shared across multiple chains; otherwise check exact single-chain Subnet backing!
        const snap = await captureStateSnapshot(ctx);

        // Stranded underlying check (strict even if adapter was unlinked, as long as adapterProbe is provided)
        if (
            adapterProbe &&
            tokenAddr !== ethers.constants.AddressZero &&
            !allowedStranded.has(tokenAddr.toLowerCase())
        ) {
            const adapterBal = await getAssetBalance(tokenAddr, adapterAddr);
            if (adapterBal.gt(0)) {
                hardViolations.push(
                    `[${deploymentLabel}:${symUtf8}] STRANDED_ADAPTER_ERC20: adapter holds ${adapterBal.toString()} raw ${symUtf8} at rest`
                );
            }
        } else if (
            adapterProbe &&
            tokenAddr === ethers.constants.AddressZero &&
            !allowedStranded.has(ethers.constants.AddressZero)
        ) {
            const adapterNativeBal = await getAssetBalance(ethers.constants.AddressZero, adapterAddr);
            if (adapterNativeBal.gt(0)) {
                hardViolations.push(
                    `[${deploymentLabel}:${symUtf8}] STRANDED_ADAPTER_NATIVE: adapter holds ${adapterNativeBal.toString()} wei native ${symUtf8} at rest`
                );
            }
        }

        // Principal vs Underlying & Host Backing vs Subnet/Inventory checks (only when active adapter matches PM)
        if (linkedAdapterMatchesPm || !hasAdapter) {
            const warnings = checkYieldInvariants(ctx, snap, []);
            for (const w of warnings) {
                // Skip duplicate stranded-underlying violation since explicit STRANDED_ADAPTER_* check ran above
                if (w.startsWith("INVARIANT_STRANDED_ADAPTER_UNDERLYING")) continue;
                if (w.startsWith("INVARIANT_")) {
                    hardViolations.push(`[${deploymentLabel}:${symUtf8}] ${w}`);
                } else {
                    softNotices.push(`[${deploymentLabel}:${symUtf8}] ${w}`);
                }
            }
        }

        // 3. Allowance Hygiene Invariants
        if (tokenAddr !== ethers.constants.AddressZero && hasAdapter) {
            // (a) When `yieldStakeBps == 0` AND adapter is currently active on PM, `PM -> adapter` allowance must be 0
            if (bps === 0 && activeAdapterAddr.toLowerCase() === adapterAddr.toLowerCase()) {
                const pmToAdapterAllowance = await getErc20Allowance(tokenAddr, pm.address, adapterAddr);
                if (pmToAdapterAllowance.gt(0)) {
                    hardViolations.push(
                        `[${deploymentLabel}:${symUtf8}] ALLOWANCE_NOT_REVOKED: PM -> Adapter allowance is ${pmToAdapterAllowance.toString()} while yieldStakeBps == 0`
                    );
                }
            }

            // (b) Adapter -> external lending pool/spoke/qiToken allowance must be 0 at rest (`forceApprove` consumed completely)
            if (adapterProbe) {
                if (hasTokenRoutes) {
                    // Unified AaveYieldAdapter / AvalancheYieldAdapter (`Venue`: 0=NONE, 1=AAVE_V3, 2=AAVE_V4, 3=BENQI)
                    try {
                        const route = await adapterProbe.tokenRoutes(tokenAddr);
                        const venueNum = Number(route.venue);
                        if (venueNum === 1) {
                            if (aavePoolAddr !== ethers.constants.AddressZero) {
                                const poolAllowance = await getErc20Allowance(tokenAddr, adapterAddr, aavePoolAddr);
                                if (poolAllowance.gt(0)) {
                                    hardViolations.push(
                                        `[${deploymentLabel}:${symUtf8}] DANGLING_POOL_ALLOWANCE: Adapter -> AavePool allowance is ${poolAllowance.toString()} at rest`
                                    );
                                }
                            }
                            if (route.target !== ethers.constants.AddressZero) {
                                const flag: boolean = await adapterProbe.isAToken(route.target);
                                if (!flag) {
                                    const msg = `[${deploymentLabel}:${symUtf8}] ATOKEN_ROUTE_DESYNC: target=${route.target} has isAToken == false`;
                                    if (allowDrift) softNotices.push(msg);
                                    else hardViolations.push(msg);
                                }
                            }
                        } else if (venueNum === 2 && route.target !== ethers.constants.AddressZero) {
                            const spokeAllowance = await getErc20Allowance(tokenAddr, adapterAddr, route.target);
                            if (spokeAllowance.gt(0)) {
                                hardViolations.push(
                                    `[${deploymentLabel}:${symUtf8}] DANGLING_SPOKE_ALLOWANCE: Adapter -> AaveV4Spoke allowance is ${spokeAllowance.toString()} at rest`
                                );
                            }
                        } else if (venueNum === 3 && route.target !== ethers.constants.AddressZero) {
                            const qiAllowance = await getErc20Allowance(tokenAddr, adapterAddr, route.target);
                            if (qiAllowance.gt(0)) {
                                hardViolations.push(
                                    `[${deploymentLabel}:${symUtf8}] DANGLING_ROUTE_ALLOWANCE: Adapter -> qiToken (${shortAddr(
                                        route.target
                                    )}) allowance is ${qiAllowance.toString()} at rest`
                                );
                            }
                            if (hasBenqiRegistry) {
                                const flag: boolean = await adapterProbe.isQiToken(route.target);
                                if (!flag) {
                                    const msg = `[${deploymentLabel}:${symUtf8}] QITOKEN_ROUTE_DESYNC: target=${route.target} has isQiToken == false`;
                                    if (allowDrift) softNotices.push(msg);
                                    else hardViolations.push(msg);
                                }
                            }
                        }
                    } catch {}
                } else if (isLegacyAaveV3 && aavePoolAddr !== ethers.constants.AddressZero) {
                    const poolAllowance = await getErc20Allowance(tokenAddr, adapterAddr, aavePoolAddr);
                    if (poolAllowance.gt(0)) {
                        hardViolations.push(
                            `[${deploymentLabel}:${symUtf8}] DANGLING_POOL_ALLOWANCE: Adapter -> AavePool allowance is ${poolAllowance.toString()} at rest`
                        );
                    }
                    const mappedAToken: string = await adapterProbe.tokenToAToken(tokenAddr);
                    if (mappedAToken !== ethers.constants.AddressZero) {
                        const flag: boolean = await adapterProbe.isAToken(mappedAToken);
                        if (!flag) {
                            hardViolations.push(
                                `[${deploymentLabel}:${symUtf8}] ATOKEN_MAP_DESYNC: tokenToAToken=${mappedAToken} has isAToken == false`
                            );
                        }
                    }
                } else if (isLegacyAaveV4) {
                    try {
                        const mkt = await adapterProbe.tokenMarkets(tokenAddr);
                        if (mkt.enabled && mkt.spoke !== ethers.constants.AddressZero) {
                            const spokeAllowance = await getErc20Allowance(tokenAddr, adapterAddr, mkt.spoke);
                            if (spokeAllowance.gt(0)) {
                                hardViolations.push(
                                    `[${deploymentLabel}:${symUtf8}] DANGLING_SPOKE_ALLOWANCE: Adapter -> AaveV4Spoke allowance is ${spokeAllowance.toString()} at rest`
                                );
                            }
                        }
                    } catch {}
                }
            }
        }

        // Also check WAVAX -> Pool/Spoke allowance when native AVAX (`address(0)`) is routed to Aave V3 or Aave V4 on AvalancheYieldAdapter
        if (
            tokenAddr === ethers.constants.AddressZero &&
            adapterProbe &&
            hasTokenRoutes &&
            hasBenqiRegistry &&
            wavaxAddr !== ethers.constants.AddressZero
        ) {
            try {
                const nativeRoute = await adapterProbe.tokenRoutes(ethers.constants.AddressZero);
                const nativeVenue = Number(nativeRoute.venue);
                if (nativeVenue === 1 && aavePoolAddr !== ethers.constants.AddressZero) {
                    const wavaxPoolAllowance = await getErc20Allowance(wavaxAddr, adapterAddr, aavePoolAddr);
                    if (wavaxPoolAllowance.gt(0)) {
                        hardViolations.push(
                            `[${deploymentLabel}:AVAX->WAVAX] DANGLING_WAVAX_POOL_ALLOWANCE: Adapter -> AavePool WAVAX allowance is ${wavaxPoolAllowance.toString()} at rest`
                        );
                    }
                } else if (nativeVenue === 2 && nativeRoute.target !== ethers.constants.AddressZero) {
                    const wavaxSpokeAllowance = await getErc20Allowance(wavaxAddr, adapterAddr, nativeRoute.target);
                    if (wavaxSpokeAllowance.gt(0)) {
                        hardViolations.push(
                            `[${deploymentLabel}:AVAX->WAVAX] DANGLING_WAVAX_SPOKE_ALLOWANCE: Adapter -> Spoke WAVAX allowance is ${wavaxSpokeAllowance.toString()} at rest`
                        );
                    }
                }
            } catch {}
        }
    }

    return {
        deploymentLabel,
        checkedSymbols,
        hardViolations,
        softNotices,
    };
}

/**
 * Registers `beforeEach` (resets per-test overrides) and `afterEach` (runs all 4 global invariants across every
 * deployment returned by `getDeployments()`) inside any Mocha `describe(...)` suite.
 *
 * Automatically skips invariant enforcement if the test itself already failed, so original test assertion errors
 * are never masked by post-failure state!
 */
export function registerGlobalInvariantHooks(
    getDeployments: () =>
        | GlobalInvariantDeployment
        | GlobalInvariantDeployment[]
        | undefined
        | Promise<GlobalInvariantDeployment | GlobalInvariantDeployment[] | undefined>
): void {
    beforeEach(() => {
        resetPerTestOverrides();
    });

    afterEach(async function () {
        // Never mask a failing test's primary assertion error
        if (this.currentTest && this.currentTest.state === "failed") {
            resetPerTestOverrides();
            return;
        }

        try {
            const raw = await getDeployments();
            if (!raw) return;
            const deployments = Array.isArray(raw) ? raw : [raw];
            const testTitle = this.currentTest?.fullTitle() ?? "Unknown Test";

            const allHardViolations: string[] = [];
            const summaryTags: string[] = [];

            for (const dep of deployments) {
                if (!dep || !dep.portfolioMain) continue;
                const res = await verifyGlobalDeploymentInvariants(dep);
                summaryTags.push(`${res.deploymentLabel}[${res.checkedSymbols.join(",") || "none"}]`);
                allHardViolations.push(...res.hardViolations);

                if (TRACE_ENABLED && res.softNotices.length > 0) {
                    for (const notice of res.softNotices) {
                        console.log(`  [afterEach Notice] ${notice}`);
                    }
                }
            }

            if (TRACE_ENABLED && summaryTags.length > 0) {
                const status = allHardViolations.length === 0 ? "PASS" : "FAIL";
                const line = `  ✓ [Global Invariants :: ${status}] ${summaryTags.join(" | ")} — (${testTitle})`;
                console.log(line);
                ensureOutputFiles();
                fs.appendFileSync(
                    MD_PATH,
                    `> **Global \`afterEach\` Invariants (${status}):** \`${summaryTags.join(" | ")}\` — _${testTitle}_\n\n`,
                    "utf8"
                );
            }

            if (STRICT_INVARIANTS && allHardViolations.length > 0) {
                expect.fail(
                    `[Global Invariant Hook] ${testTitle} violated ${allHardViolations.length} protocol invariant(s):\n  - ${allHardViolations.join(
                        "\n  - "
                    )}`
                );
            }
        } finally {
            resetPerTestOverrides();
        }
    });
}
