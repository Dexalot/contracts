import Utils from "./utils";
import * as f from "./MakeTestSuite";
import {
    auditStep,
    AuditAssetContext,
    registerGlobalInvariantHooks,
    verifyGlobalDeploymentInvariants,
    GlobalInvariantDeployment,
    maxRoundingDust,
} from "./helpers/AuditTracer";
import { expect } from "chai";
import { ethers } from "hardhat";
import { SignerWithAddress } from "@nomiclabs/hardhat-ethers/signers";
import { BigNumber, Contract } from "ethers";

/**
 * Idea #4: Seeded Stateful Property / Invariant Fuzz Monkey (`TestYieldInvariantsFuzz.ts`)
 *
 * Exercises randomized multi-step state-machine transitions across all unified yield adapters & protocols:
 *   1) Avalanche C-Chain (`AvalancheYieldAdapter` -> BENQI `qiAVAX` native 18d + `qiUSDC` 6d ERC-20)
 *   2) Arbitrum & Base   (`AaveYieldAdapter`      -> Arbitrum `WETH` 18d on Aave V3 + `USDT` 6d on Aave V4; Base `WETHB` 18d on Aave V4)
 *   3) Avalanche Tri-Venue (`AvalancheYieldAdapter` -> 3 tokens across ALL 3 protocols simultaneously:
 *                           Native `AVAX` 18d wrap/unwrap on Aave V4 + `USDT` 6d on Aave V3 + `USDC` 6d on BENQI)
 *
 * Environment knobs:
 *   FUZZ_SEED=20261204   Deterministic PRNG seed (logged on start & printed on any failure for 1-cmd replay).
 *   FUZZ_STEPS=60        Number of randomized actions per campaign (default: 60).
 *   AUDIT_TRACE=true     Logs every fuzzed step's state-delta box to stdout & `coverage/audit-trace.md`.
 *
 * Replay any failure deterministically:
 *   FUZZ_SEED=<seed> FUZZ_STEPS=60 AUDIT_TRACE=true npx hardhat test test/TestYieldInvariantsFuzz.ts
 *   FUZZ_SEED=99999 FUZZ_STEPS=200 npx hardhat test test/TestYieldInvariantsFuzz.ts
 */

const DEFAULT_SEED = Number(process.env.FUZZ_SEED ?? 20261204);
const STEPS_PER_CAMPAIGN = Number(process.env.FUZZ_STEPS ?? 60);
const VERBOSE_FUZZ =
    process.env.AUDIT_TRACE === "true" ||
    process.env.AUDIT_TRACE === "1" ||
    process.env.TEST_DEBUG === "true" ||
    process.env.DEBUG === "1";

/**
 * Fast, deterministic Mulberry32 PRNG so every fuzz campaign is 100% reproducible across OSes.
 */
class SeededRng {
    private state: number;

    constructor(public readonly seed: number) {
        this.state = seed >>> 0;
    }

    nextFloat(): number {
        this.state = (this.state + 0x6d2b79f5) >>> 0;
        let t = Math.imul(this.state ^ (this.state >>> 15), 1 | this.state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    }

    nextInt(minInclusive: number, maxInclusive: number): number {
        if (maxInclusive <= minInclusive) return minInclusive;
        return minInclusive + Math.floor(this.nextFloat() * (maxInclusive - minInclusive + 1));
    }

    pick<T>(items: T[]): T {
        return items[this.nextInt(0, items.length - 1)];
    }

    weightedPick<T>(entries: Array<{ weight: number; value: T }>): T {
        const total = entries.reduce((acc, e) => acc + e.weight, 0);
        let r = this.nextFloat() * total;
        for (const e of entries) {
            if (r < e.weight) return e.value;
            r -= e.weight;
        }
        return entries[entries.length - 1].value;
    }
}

type FuzzActionType =
    | "DEPOSIT"
    | "WITHDRAW_SMALL_IDLE"
    | "WITHDRAW_LARGE_SHORTFALL"
    | "REBALANCE"
    | "SET_STAKE_BPS"
    | "ACCRUE_YIELD"
    | "HARVEST_YIELD"
    | "IMPAIR_POOL_LIQUIDITY"
    | "RESTORE_POOL_LIQUIDITY"
    | "FUND_FEE_BUFFER"
    | "COLLECT_FEES"
    | "UNWIND_PRINCIPAL"
    | "RECONCILE_PRINCIPAL";

const ACTION_WEIGHTS: Array<{ weight: number; value: FuzzActionType }> = [
    { weight: 18, value: "DEPOSIT" },
    { weight: 14, value: "WITHDRAW_SMALL_IDLE" },
    { weight: 14, value: "WITHDRAW_LARGE_SHORTFALL" },
    { weight: 14, value: "REBALANCE" },
    { weight: 8, value: "SET_STAKE_BPS" },
    { weight: 10, value: "ACCRUE_YIELD" },
    { weight: 8, value: "HARVEST_YIELD" },
    { weight: 5, value: "IMPAIR_POOL_LIQUIDITY" },
    { weight: 5, value: "RESTORE_POOL_LIQUIDITY" },
    { weight: 3, value: "FUND_FEE_BUFFER" },
    { weight: 3, value: "COLLECT_FEES" },
    { weight: 2, value: "UNWIND_PRINCIPAL" },
    { weight: 2, value: "RECONCILE_PRINCIPAL" },
];

describe("Yield Adapter Stateful Invariant Fuzzing (Idea #4)", function () {
    this.timeout(300_000);

    let owner: SignerWithAddress;
    let trader1: SignerWithAddress;
    let trader2: SignerWithAddress;
    let activeDeployments: GlobalInvariantDeployment[] = [];

    before(async () => {
        const acc = await f.getAccounts();
        owner = acc.owner;
        trader1 = acc.trader1;
        trader2 = acc.trader2;
    });

    beforeEach(() => {
        activeDeployments = [];
    });

    // Global afterEach safety net across whichever chain deployments the campaign instantiated
    registerGlobalInvariantHooks(() => activeDeployments);

    async function assertStepInvariantsOrDumpHistory(
        deployments: GlobalInvariantDeployment[],
        seed: number,
        stepIdx: number,
        history: string[]
    ) {
        const violations: string[] = [];
        for (const dep of deployments) {
            const res = await verifyGlobalDeploymentInvariants(dep);
            violations.push(...res.hardViolations);
        }
        if (violations.length > 0) {
            const tail = history.slice(-20).join("\n    ");
            expect.fail(
                `[Fuzz Invariant Failure] Seed=${seed} at Step #${stepIdx}!\n` +
                    `  Replay command:\n` +
                    `    FUZZ_SEED=${seed} FUZZ_STEPS=${STEPS_PER_CAMPAIGN} AUDIT_TRACE=true npx hardhat test test/TestYieldInvariantsFuzz.ts\n` +
                    `  Violations:\n    - ${violations.join("\n    - ")}\n` +
                    `  Recent Action History (last ${Math.min(20, history.length)} steps):\n    ${tail}`
            );
        }
    }

    it("Campaign 1: BENQI Native AVAX (18d) + ERC-20 USDC (6d) randomized lifecycle & impaired-pool Terminal Exit", async () => {
        const campaignSeed = DEFAULT_SEED;
        const rng = new SeededRng(campaignSeed);
        const history: string[] = [];

        const contracts = await f.deployCompleteAvaxPortfolio(true);
        const portfolioMain = contracts.portfolioMain;
        const portfolioSub = contracts.portfolioSub;
        const adapter = contracts.avalancheYieldAdapter;
        const mockQiAvax = contracts.mockQiAvax;

        // Register 6-decimal USDC on BENQI alongside native 18-decimal AVAX to stress both decimal regimes
        const usdc = await f.deployMockToken("USDC", 6);
        const AVAX = Utils.fromUtf8("AVAX");
        const USDC = Utils.fromUtf8("USDC");
        await f.addToken(portfolioMain, portfolioSub, usdc, 0.5);
        const mockQiUsdc = await f.addAvalancheBenqiMarket(
            portfolioMain,
            adapter,
            usdc,
            "BENQI USDC",
            "qiUSDC",
            8000
        );

        // Pre-mint generous host-wallet liquidity for both traders
        await usdc.mint(trader1.address, Utils.parseUnits("1000000", 6));
        await usdc.mint(trader2.address, Utils.parseUnits("1000000", 6));
        await usdc.mint(owner.address, Utils.parseUnits("1000000", 6));
        await usdc.connect(trader1).approve(portfolioMain.address, ethers.constants.MaxUint256);
        await usdc.connect(trader2).approve(portfolioMain.address, ethers.constants.MaxUint256);
        await usdc.connect(owner).approve(portfolioMain.address, ethers.constants.MaxUint256);
        await usdc.connect(owner).approve(mockQiUsdc.address, ethers.constants.MaxUint256);

        activeDeployments = [
            {
                label: "AVAX-BENQI-FUZZ",
                portfolioMain,
                portfolioSub,
                yieldAdapter: adapter,
            },
        ];

        // Track how much pool cash we temporarily drained per asset so RESTORE_POOL_LIQUIDITY can replenish it cleanly
        let withheldAvaxPoolCash = BigNumber.from(0);
        let withheldUsdcPoolCash = BigNumber.from(0);

        console.log(`    [Fuzz Campaign 1 :: BENQI AVAX+USDC] seed=${campaignSeed}, steps=${STEPS_PER_CAMPAIGN}`);

        for (let step = 1; step <= STEPS_PER_CAMPAIGN; step++) {
            const isNative = rng.nextFloat() < 0.5;
            const sym = isNative ? AVAX : USDC;
            const symName = isNative ? "AVAX" : "USDC";
            const decimals = isNative ? 18 : 6;
            const tokenAddr = isNative ? ethers.constants.AddressZero : usdc.address;
            const trader = rng.pick([trader1, trader2]);
            const traderTag = trader.address === trader1.address ? "T1" : "T2";
            const action = rng.weightedPick(ACTION_WEIGHTS);

            const ctx: AuditAssetContext = {
                suite: `Fuzz-BENQI(seed=${campaignSeed})`,
                portfolioMain,
                portfolioSub,
                yieldAdapter: adapter,
                hostSymbol: sym,
                underlyingAddress: tokenAddr,
                decimals,
                trader: trader.address,
            };

            let desc = `S${step}[${symName}:${action}]`;

            if (action === "DEPOSIT") {
                const wholeUnits = rng.nextInt(2, 45);
                desc += ` ${traderTag} deposits ${wholeUnits} ${symName}`;
                await auditStep(desc, ctx, async () => {
                    if (isNative) {
                        return f.depositNative(portfolioMain, trader, String(wholeUnits));
                    } else {
                        return f.depositToken(portfolioMain, trader, usdc, 6, USDC, String(wholeUnits));
                    }
                });
            } else if (action === "WITHDRAW_SMALL_IDLE" || action === "WITHDRAW_LARGE_SHORTFALL") {
                const subBal = (await portfolioSub.getBalance(trader.address, sym)).available;
                if (subBal.lte(Utils.parseUnits("1", decimals))) {
                    // Fallback to deposit when trader has no Subnet balance yet
                    const wholeUnits = rng.nextInt(5, 30);
                    desc = `S${step}[${symName}:DEPOSIT_SEED] ${traderTag} deposits ${wholeUnits} ${symName}`;
                    await auditStep(desc, ctx, async () =>
                        isNative
                            ? f.depositNative(portfolioMain, trader, String(wholeUnits))
                            : f.depositToken(portfolioMain, trader, usdc, 6, USDC, String(wholeUnits))
                    );
                } else {
                    const pct = action === "WITHDRAW_SMALL_IDLE" ? rng.nextInt(5, 22) : rng.nextInt(45, 95);
                    let withdrawRaw = subBal.mul(pct).div(100);
                    if (withdrawRaw.isZero()) withdrawRaw = subBal;
                    const humanStr = ethers.utils.formatUnits(withdrawRaw, decimals);

                    // Check whether host chain has enough liquid backing (`pmUserIdle + poolLiq`) to cover `withdrawRaw`
                    const pmBal = isNative
                        ? await ethers.provider.getBalance(portfolioMain.address)
                        : await usdc.balanceOf(portfolioMain.address);
                    const fees = await portfolioMain.bridgeFeeCollected(sym);
                    const userIdle = pmBal.gt(fees) ? pmBal.sub(fees) : BigNumber.from(0);
                    const poolLiq = await adapter.getAvailableLiquidity(tokenAddr);
                    const maxDust = maxRoundingDust(decimals);

                    desc += ` ${traderTag} withdraws ${humanStr} ${symName} (${pct}%)`;
                    if (withdrawRaw.gt(userIdle.add(poolLiq).add(maxDust))) {
                        // Insufficient liquid host backing (e.g., pool cash drained): skip Subnet burn so Subnet & Host stay 1:1
                        desc += " [skip: host liquid backing < withdrawAmt]";
                    } else {
                        await auditStep(desc, ctx, () =>
                            f.withdrawToken(portfolioSub, trader, sym, decimals, humanStr)
                        );
                    }
                }
            } else if (action === "REBALANCE") {
                desc += ` keeper rebalanceYield(${symName})`;
                await auditStep(desc, ctx, () => adapter.rebalanceYield(sym));
            } else if (action === "SET_STAKE_BPS") {
                const bps = rng.pick([0, 2500, 5000, 8000, 10000]);
                desc += ` admin setYieldStakeBps(${symName}, ${bps})`;
                await auditStep(desc, ctx, () => portfolioMain.setYieldStakeBps(sym, bps));
            } else if (action === "ACCRUE_YIELD") {
                // Mix 1-wei / sub-dust yield and normal yield to stress the 2-wei harvest cushion
                const rawYield =
                    rng.nextFloat() < 0.35
                        ? BigNumber.from(rng.nextInt(1, 25))
                        : Utils.parseUnits(String(rng.nextInt(1, 5)), decimals);
                desc += ` pool accrues +${rawYield.toString()} raw ${symName} yield`;
                await auditStep(desc, ctx, async () => {
                    if (isNative) {
                        return mockQiAvax.connect(owner).accrueYield(adapter.address, { value: rawYield });
                    } else {
                        return mockQiUsdc.connect(owner).accrueYield(adapter.address, rawYield);
                    }
                });
            } else if (action === "HARVEST_YIELD") {
                const totalUnd = await adapter.callStatic.getTotalUnderlying(tokenAddr);
                const staked = await adapter.principalStaked(tokenAddr);
                const poolLiq = await adapter.getAvailableLiquidity(tokenAddr);
                desc += ` keeper harvestYield(${symName})`;
                if (totalUnd.lte(staked.add(2)) || poolLiq.isZero()) {
                    desc += " [expect NoYieldAvailable]";
                    await expect(auditStep(desc, ctx, () => adapter.harvestYield(sym))).to.be.revertedWithCustomError(
                        adapter,
                        "NoYieldAvailable"
                    );
                } else {
                    await auditStep(desc, ctx, () => adapter.harvestYield(sym));
                }
            } else if (action === "IMPAIR_POOL_LIQUIDITY") {
                const curLiq = await adapter.getAvailableLiquidity(tokenAddr);
                if (curLiq.gt(0)) {
                    const drainPct = rng.pick([40, 75, 95, 100]);
                    const drainAmt = curLiq.mul(drainPct).div(100);
                    if (drainAmt.gt(0)) {
                        const newLiq = curLiq.sub(drainAmt);
                        desc += ` drain ${drainPct}% pool cash (${curLiq.toString()} -> ${newLiq.toString()})`;
                        if (isNative) {
                            await ethers.provider.send("hardhat_setBalance", [mockQiAvax.address, newLiq.toHexString()]);
                            withheldAvaxPoolCash = withheldAvaxPoolCash.add(drainAmt);
                        } else {
                            await ethers.provider.send("hardhat_impersonateAccount", [mockQiUsdc.address]);
                            const qSigner = await ethers.getSigner(mockQiUsdc.address);
                            await f.setHardhatBalance(qSigner, Utils.toWei("1"));
                            await usdc.connect(qSigner).transfer(owner.address, drainAmt);
                            await f.setHardhatBalance(qSigner, BigNumber.from(0));
                            await ethers.provider.send("hardhat_stopImpersonatingAccount", [mockQiUsdc.address]);
                            withheldUsdcPoolCash = withheldUsdcPoolCash.add(drainAmt);
                        }
                    }
                }
            } else if (action === "RESTORE_POOL_LIQUIDITY") {
                if (isNative && withheldAvaxPoolCash.gt(0)) {
                    const cur = await ethers.provider.getBalance(mockQiAvax.address);
                    const restored = cur.add(withheldAvaxPoolCash);
                    desc += ` restore +${withheldAvaxPoolCash.toString()} wei AVAX pool cash`;
                    await ethers.provider.send("hardhat_setBalance", [mockQiAvax.address, restored.toHexString()]);
                    withheldAvaxPoolCash = BigNumber.from(0);
                } else if (!isNative && withheldUsdcPoolCash.gt(0)) {
                    desc += ` restore +${withheldUsdcPoolCash.toString()} raw USDC pool cash`;
                    await usdc.connect(owner).transfer(mockQiUsdc.address, withheldUsdcPoolCash);
                    withheldUsdcPoolCash = BigNumber.from(0);
                }
            } else if (action === "FUND_FEE_BUFFER") {
                const rawBuf = isNative ? Utils.toWei("0.1") : BigNumber.from(500);
                desc += ` admin fundBridgeFeeBuffer(${symName}, ${rawBuf.toString()})`;
                await auditStep(desc, ctx, () =>
                    isNative
                        ? portfolioMain.fundBridgeFeeBuffer(AVAX, rawBuf, { value: rawBuf })
                        : portfolioMain.fundBridgeFeeBuffer(USDC, rawBuf)
                );
            } else if (action === "COLLECT_FEES") {
                desc += ` admin collectBridgeFees([${symName}])`;
                await auditStep(desc, ctx, () => portfolioMain.collectBridgeFees([sym]));
            } else if (action === "UNWIND_PRINCIPAL") {
                desc += ` admin withdrawPrincipalToPortfolio(${symName})`;
                await auditStep(desc, ctx, () => adapter.withdrawPrincipalToPortfolio(tokenAddr));
            } else if (action === "RECONCILE_PRINCIPAL") {
                desc += ` admin reconcilePrincipal(${symName})`;
                await auditStep(desc, ctx, () => adapter.reconcilePrincipal(tokenAddr));
            }

            history.push(desc);
            if (VERBOSE_FUZZ) {
                // `auditStep` already logged box; keep history synced
            }
            await assertStepInvariantsOrDumpHistory(activeDeployments, campaignSeed, step, history);
        }

        // Terminal Full-Exit Solvency Proof: restore any withheld borrower liquidity, harvest yield,
        // withdraw 100% of both traders' Subnet balances, collect all fees, and prove 0 staked & 0 Subnet liabilities!
        if (withheldAvaxPoolCash.gt(0)) {
            const cur = await ethers.provider.getBalance(mockQiAvax.address);
            await ethers.provider.send("hardhat_setBalance", [
                mockQiAvax.address,
                cur.add(withheldAvaxPoolCash).toHexString(),
            ]);
        }
        if (withheldUsdcPoolCash.gt(0)) {
            await usdc.connect(owner).transfer(mockQiUsdc.address, withheldUsdcPoolCash);
        }

        for (const [sym, dec, addr] of [
            [AVAX, 18, ethers.constants.AddressZero],
            [USDC, 6, usdc.address],
        ] as Array<[string, number, string]>) {
            const und = await adapter.callStatic.getTotalUnderlying(addr);
            const stk = await adapter.principalStaked(addr);
            if (und.gt(stk.add(2))) {
                await adapter.harvestYield(sym);
            }
            for (const t of [trader1, trader2]) {
                const avail = (await portfolioSub.getBalance(t.address, sym)).available;
                if (avail.gt(0)) {
                    await f.withdrawToken(portfolioSub, t, sym, dec, ethers.utils.formatUnits(avail, dec));
                }
            }
            await portfolioMain.setYieldStakeBps(sym, 0);
            await adapter.withdrawPrincipalToPortfolio(addr);
            await portfolioMain.collectBridgeFees([sym]);

            expect(await adapter.principalStaked(addr)).to.equal(0);
            expect(await portfolioSub.tokenTotals(sym)).to.equal(0);
            expect(await portfolioMain.bridgeFeeCollected(sym)).to.equal(0);
        }
    });

    it("Campaign 2: Unified AaveYieldAdapter — Arbitrum Dual-Protocol (WETH 18d on Aave V3 + USDT 6d on Aave V4) & Base (WETHB 18d on Aave V4)", async () => {
        const campaignSeed = DEFAULT_SEED + 1;
        const rng = new SeededRng(campaignSeed);
        const history: string[] = [];

        const mc = await f.deployCompleteMultiChainPortfolio(true);
        const { arbitrumChain, baseChain } = f.getChains();
        const portfolioSub = mc.portfolioSub;
        const inventoryManager = mc.inventoryManager;

        // 1) Arbitrum One: Unified AaveYieldAdapter (V3 + V4 simultaneous)
        const portfolioArb = mc.portfolioArb.portfolioMain;
        const WETH = Utils.fromUtf8("WETH");
        const ETH = Utils.fromUtf8("ETH");
        const USDT = Utils.fromUtf8("USDT");

        await portfolioArb.setYieldStakeBps(WETH, 0);
        const arbUnified = await f.deployAaveYieldAdapter(mc.portfolioArb, {
            enableV3: true,
            enableV4: true,
            defaultWethVenue: "V3",
        });
        const arbAdapter = arbUnified.aaveYieldAdapter;
        const arbV3Pool = arbUnified.mockAavePool!;
        const arbV4Hub = arbUnified.mockAaveV4Hub!;
        const arbV4Spoke = arbUnified.mockAaveV4Spoke!;
        const wethArb = arbUnified.weth;

        await portfolioArb.setBridgeParam(WETH, 0, Utils.toWei("0.01"), false);
        await portfolioArb.setYieldStakeBps(WETH, 8000);
        const aWethAddr = (await arbV3Pool.getReserveData(wethArb.address)).aTokenAddress;
        const aWeth = await ethers.getContractAt("MockToken", aWethAddr);

        // Add 6-decimal USDT on Arbitrum routed to Aave V4 Spoke/Hub on the SAME AaveYieldAdapter
        const usdtArb = await f.deployMockToken("USDT", 6);
        await f.addToken(portfolioArb, portfolioSub, usdtArb, 0.5, 0, true, 0, "USDT");
        await arbV4Spoke.initReserve(usdtArb.address);
        await arbAdapter.setAaveV4Token(usdtArb.address);
        await portfolioArb.setYieldStakeBps(USDT, 8000);

        for (const signer of [trader1, trader2, owner]) {
            await usdtArb.mint(signer.address, Utils.parseUnits("1000000", 6));
            await usdtArb.connect(signer).approve(portfolioArb.address, ethers.constants.MaxUint256);
        }
        await usdtArb.connect(owner).approve(arbV4Spoke.address, ethers.constants.MaxUint256);

        // 2) Base: Unified AaveYieldAdapter (V4-only deployment mode)
        const portfolioBase = mc.portfolioBase.portfolioMain;
        const WETHB = Utils.fromUtf8("WETHB");
        const ETHB = Utils.fromUtf8("ETHB");

        await portfolioBase.setYieldStakeBps(WETHB, 0);
        const baseUnified = await f.deployAaveYieldAdapter(mc.portfolioBase, {
            enableV3: false,
            enableV4: true,
            defaultWethVenue: "V4",
        });
        const baseAdapter = baseUnified.aaveYieldAdapter;
        const baseV4Hub = baseUnified.mockAaveV4Hub!;
        const baseV4Spoke = baseUnified.mockAaveV4Spoke!;
        const wethBase = baseUnified.weth;
        await portfolioBase.setBridgeParam(WETHB, 0, Utils.toWei("0.01"), false);
        await portfolioBase.setYieldStakeBps(WETHB, 8000);

        activeDeployments = [
            {
                label: "ARB-UNIFIED-V3-V4",
                portfolioMain: portfolioArb,
                inventoryManager,
                yieldAdapter: arbAdapter,
                chainListOrgId: arbitrumChain.chainListOrgId,
            },
            {
                label: "BASE-UNIFIED-V4",
                portfolioMain: portfolioBase,
                inventoryManager,
                yieldAdapter: baseAdapter,
                chainListOrgId: baseChain.chainListOrgId,
            },
        ];

        const usdtArbAssetId = await arbV4Hub.tokenToAssetId(usdtArb.address);
        const wethBaseAssetId = await baseV4Hub.tokenToAssetId(wethBase.address);

        let withheldArbWeth = BigNumber.from(0);
        let withheldArbUsdt = BigNumber.from(0);
        let withheldBaseWeth = BigNumber.from(0);

        type Campaign2Leg = "ARB_WETH_V3" | "ARB_USDT_V4" | "BASE_WETHB_V4";
        const LEG_WEIGHTS: Array<{ weight: number; value: Campaign2Leg }> = [
            { weight: 38, value: "ARB_WETH_V3" },
            { weight: 34, value: "ARB_USDT_V4" },
            { weight: 28, value: "BASE_WETHB_V4" },
        ];

        console.log(
            `    [Fuzz Campaign 2 :: Unified AaveYieldAdapter — Arb(WETH:V3 + USDT:V4) & Base(WETHB:V4)] seed=${campaignSeed}, steps=${STEPS_PER_CAMPAIGN}`
        );

        for (let step = 1; step <= STEPS_PER_CAMPAIGN; step++) {
            const leg = rng.weightedPick(LEG_WEIGHTS);
            const isArbWeth = leg === "ARB_WETH_V3";
            const isArbUsdt = leg === "ARB_USDT_V4";
            const pm = isArbWeth || isArbUsdt ? portfolioArb : portfolioBase;
            const adapter = isArbWeth || isArbUsdt ? arbAdapter : baseAdapter;
            const token = isArbWeth ? wethArb : isArbUsdt ? usdtArb : wethBase;
            const decimals = isArbUsdt ? 6 : 18;
            const hostSym = isArbWeth ? WETH : isArbUsdt ? USDT : WETHB;
            const subSym = isArbWeth ? ETH : isArbUsdt ? USDT : ETHB;
            const chainId = isArbWeth || isArbUsdt ? arbitrumChain.chainListOrgId : baseChain.chainListOrgId;
            const symTag = isArbWeth ? "ARB:WETH(V3)" : isArbUsdt ? "ARB:USDT(V4)" : "BASE:WETHB(V4)";
            const symbolId = Utils.fromUtf8(`${isArbWeth ? "WETH" : isArbUsdt ? "USDT" : "WETHB"}${chainId}`);

            const trader = rng.pick([trader1, trader2]);
            const traderTag = trader.address === trader1.address ? "T1" : "T2";
            const action = rng.weightedPick(ACTION_WEIGHTS);

            const ctx: AuditAssetContext = {
                suite: `Fuzz-UnifiedAave(seed=${campaignSeed})`,
                portfolioMain: pm,
                portfolioSub,
                inventoryManager,
                yieldAdapter: adapter,
                hostSymbol: hostSym,
                subSymbol: subSym,
                symbolId,
                underlyingAddress: token.address,
                decimals,
                l1Decimals: decimals,
                trader: trader.address,
            };

            let desc = `S${step}[${symTag}:${action}]`;

            if (action === "DEPOSIT") {
                const amt = isArbUsdt ? rng.nextInt(5, 100) : rng.nextInt(2, 30);
                desc += ` ${traderTag} deposits ${amt}`;
                await auditStep(desc, ctx, () =>
                    isArbUsdt
                        ? f.depositToken(pm, trader, usdtArb, 6, USDT, String(amt))
                        : f.depositNative(pm, trader, String(amt))
                );
            } else if (action === "WITHDRAW_SMALL_IDLE" || action === "WITHDRAW_LARGE_SHORTFALL") {
                const subAvail = (await portfolioSub.getBalance(trader.address, subSym)).available;
                const invAvail = await inventoryManager.get(subSym, symbolId);
                const maxRedeemableOnChain = subAvail.lt(invAvail) ? subAvail : invAvail;
                const minThreshold = isArbUsdt ? Utils.parseUnits("2", 6) : Utils.toWei("0.5");

                if (maxRedeemableOnChain.lte(minThreshold)) {
                    const amt = isArbUsdt ? rng.nextInt(10, 60) : rng.nextInt(5, 25);
                    desc = `S${step}[${symTag}:DEPOSIT_SEED] ${traderTag} deposits ${amt}`;
                    await auditStep(desc, ctx, () =>
                        isArbUsdt
                            ? f.depositToken(pm, trader, usdtArb, 6, USDT, String(amt))
                            : f.depositNative(pm, trader, String(amt))
                    );
                } else {
                    const pct = action === "WITHDRAW_SMALL_IDLE" ? rng.nextInt(5, 22) : rng.nextInt(45, 95);
                    let withdrawRaw = maxRedeemableOnChain.mul(pct).div(100);
                    if (withdrawRaw.isZero()) withdrawRaw = maxRedeemableOnChain;
                    const humanStr = ethers.utils.formatUnits(withdrawRaw, decimals);

                    const pmBal = await token.balanceOf(pm.address);
                    const fees = await pm.bridgeFeeCollected(hostSym);
                    const userIdle = pmBal.gt(fees) ? pmBal.sub(fees) : BigNumber.from(0);
                    const poolLiq = await adapter.getAvailableLiquidity(token.address);
                    const maxDust = maxRoundingDust(decimals);

                    desc += ` ${traderTag} withdraws ${humanStr} (${pct}%)`;
                    if (withdrawRaw.gt(userIdle.add(poolLiq).add(maxDust))) {
                        desc += " [skip: host liquid backing < withdrawAmt]";
                    } else {
                        await auditStep(desc, ctx, () =>
                            f.withdrawTokenToDst(portfolioSub, trader, subSym, decimals, humanStr, chainId)
                        );
                    }
                }
            } else if (action === "REBALANCE") {
                desc += ` keeper rebalanceYield`;
                await auditStep(desc, ctx, () => adapter.rebalanceYield(hostSym));
            } else if (action === "SET_STAKE_BPS") {
                const bps = rng.pick([0, 3000, 7500, 8000, 10000]);
                desc += ` admin setYieldStakeBps(${bps})`;
                await auditStep(desc, ctx, () => pm.setYieldStakeBps(hostSym, bps));
            } else if (action === "ACCRUE_YIELD") {
                const rawYield =
                    rng.nextFloat() < 0.35
                        ? BigNumber.from(rng.nextInt(1, 25))
                        : Utils.parseUnits(String(rng.nextInt(1, 4)), decimals);
                desc += ` accrue +${rawYield.toString()} raw yield`;
                if (isArbWeth) {
                    await wethArb.connect(owner).deposit({ value: rawYield });
                    await wethArb.connect(owner).approve(arbV3Pool.address, rawYield);
                    await auditStep(desc, ctx, () =>
                        arbV3Pool.connect(owner).accrueYield(wethArb.address, adapter.address, rawYield)
                    );
                } else if (isArbUsdt) {
                    await auditStep(desc, ctx, () =>
                        arbV4Spoke.connect(owner).accrueYield(usdtArb.address, adapter.address, rawYield)
                    );
                } else {
                    await wethBase.connect(owner).deposit({ value: rawYield });
                    await wethBase.connect(owner).approve(baseV4Spoke.address, rawYield);
                    await auditStep(desc, ctx, () =>
                        baseV4Spoke.connect(owner).accrueYield(wethBase.address, adapter.address, rawYield)
                    );
                }
            } else if (action === "HARVEST_YIELD") {
                const totalUnd = await adapter.callStatic.getTotalUnderlying(token.address);
                const staked = await adapter.principalStaked(token.address);
                const poolLiq = await adapter.getAvailableLiquidity(token.address);
                desc += ` keeper harvestYield`;
                if (totalUnd.lte(staked.add(2)) || poolLiq.isZero()) {
                    desc += " [expect NoYieldAvailable]";
                    await expect(auditStep(desc, ctx, () => adapter.harvestYield(hostSym))).to.be.revertedWithCustomError(
                        adapter,
                        "NoYieldAvailable"
                    );
                } else {
                    await auditStep(desc, ctx, () => adapter.harvestYield(hostSym));
                }
            } else if (action === "IMPAIR_POOL_LIQUIDITY") {
                const curLiq = await adapter.getAvailableLiquidity(token.address);
                if (curLiq.gt(0)) {
                    const drainPct = rng.pick([50, 85, 100]);
                    const drainAmt = curLiq.mul(drainPct).div(100);
                    if (drainAmt.gt(0)) {
                        desc += ` drain ${drainPct}% pool cash (${drainAmt.toString()} raw)`;
                        if (isArbWeth) {
                            await ethers.provider.send("hardhat_impersonateAccount", [aWeth.address]);
                            const aSigner = await ethers.getSigner(aWeth.address);
                            await f.setHardhatBalance(aSigner, Utils.toWei("1"));
                            await wethArb.connect(aSigner).transfer(owner.address, drainAmt);
                            await f.setHardhatBalance(aSigner, BigNumber.from(0));
                            await ethers.provider.send("hardhat_stopImpersonatingAccount", [aWeth.address]);
                            withheldArbWeth = withheldArbWeth.add(drainAmt);
                        } else if (isArbUsdt) {
                            await arbV4Hub.transferOut(usdtArbAssetId, owner.address, drainAmt);
                            withheldArbUsdt = withheldArbUsdt.add(drainAmt);
                        } else {
                            await baseV4Hub.transferOut(wethBaseAssetId, owner.address, drainAmt);
                            withheldBaseWeth = withheldBaseWeth.add(drainAmt);
                        }
                    }
                }
            } else if (action === "RESTORE_POOL_LIQUIDITY") {
                if (isArbWeth && withheldArbWeth.gt(0)) {
                    desc += ` restore +${withheldArbWeth.toString()} wei Arb aWETH cash`;
                    await wethArb.connect(owner).transfer(aWeth.address, withheldArbWeth);
                    withheldArbWeth = BigNumber.from(0);
                } else if (isArbUsdt && withheldArbUsdt.gt(0)) {
                    desc += ` restore +${withheldArbUsdt.toString()} raw Arb USDT Hub cash`;
                    await usdtArb.connect(owner).transfer(arbV4Hub.address, withheldArbUsdt);
                    withheldArbUsdt = BigNumber.from(0);
                } else if (!isArbWeth && !isArbUsdt && withheldBaseWeth.gt(0)) {
                    desc += ` restore +${withheldBaseWeth.toString()} wei Base Hub cash`;
                    await wethBase.connect(owner).transfer(baseV4Hub.address, withheldBaseWeth);
                    withheldBaseWeth = BigNumber.from(0);
                }
            } else if (action === "FUND_FEE_BUFFER") {
                const buf = isArbUsdt ? BigNumber.from(500) : BigNumber.from(1000);
                if (!isArbUsdt) {
                    await (token as Contract).connect(owner).deposit({ value: buf });
                    await token.connect(owner).approve(pm.address, buf);
                }
                desc += ` admin fundBridgeFeeBuffer(${buf.toString()} raw)`;
                await auditStep(desc, ctx, () => pm.fundBridgeFeeBuffer(hostSym, buf));
            } else if (action === "COLLECT_FEES") {
                desc += ` admin collectBridgeFees`;
                await auditStep(desc, ctx, () => pm.collectBridgeFees([hostSym]));
            } else if (action === "UNWIND_PRINCIPAL") {
                desc += ` admin withdrawPrincipalToPortfolio`;
                await auditStep(desc, ctx, () => adapter.withdrawPrincipalToPortfolio(token.address));
            } else if (action === "RECONCILE_PRINCIPAL") {
                desc += ` admin reconcilePrincipal`;
                await auditStep(desc, ctx, () => adapter.reconcilePrincipal(token.address));
            }

            history.push(desc);
            await assertStepInvariantsOrDumpHistory(activeDeployments, campaignSeed, step, history);
        }

        // Terminal Full-Exit Solvency Proof across Unified AaveYieldAdapter on Arbitrum (V3+V4) & Base (V4)
        if (withheldArbWeth.gt(0)) {
            await wethArb.connect(owner).transfer(aWeth.address, withheldArbWeth);
        }
        if (withheldArbUsdt.gt(0)) {
            await usdtArb.connect(owner).transfer(arbV4Hub.address, withheldArbUsdt);
        }
        if (withheldBaseWeth.gt(0)) {
            await wethBase.connect(owner).transfer(baseV4Hub.address, withheldBaseWeth);
        }

        for (const [pm, adapter, tok, dec, hostSym, subSym, chainId] of [
            [portfolioArb, arbAdapter, wethArb, 18, WETH, ETH, arbitrumChain.chainListOrgId],
            [portfolioArb, arbAdapter, usdtArb, 6, USDT, USDT, arbitrumChain.chainListOrgId],
            [portfolioBase, baseAdapter, wethBase, 18, WETHB, ETHB, baseChain.chainListOrgId],
        ] as Array<[Contract, Contract, Contract, number, string, string, number]>) {
            const und = await adapter.callStatic.getTotalUnderlying(tok.address);
            const stk = await adapter.principalStaked(tok.address);
            if (und.gt(stk.add(2))) {
                await adapter.harvestYield(hostSym);
            }
            for (const t of [trader1, trader2]) {
                const avail = (await portfolioSub.getBalance(t.address, subSym)).available;
                if (avail.gt(0)) {
                    await f.withdrawTokenToDst(
                        portfolioSub,
                        t,
                        subSym,
                        dec,
                        ethers.utils.formatUnits(avail, dec),
                        chainId
                    );
                }
            }
            await pm.setYieldStakeBps(hostSym, 0);
            await adapter.withdrawPrincipalToPortfolio(tok.address);
            await pm.collectBridgeFees([hostSym]);

            expect(await adapter.principalStaked(tok.address)).to.equal(0);
            expect(await pm.bridgeFeeCollected(hostSym)).to.equal(0);
            expect(await tok.balanceOf(pm.address)).to.equal(0);
        }
    });

    it("Campaign 3: Avalanche Tri-Venue — 3 Tokens Across All 3 Protocols Simultaneously (AVAX 18d on Aave V4 + USDT 6d on Aave V3 + USDC 6d on BENQI)", async () => {
        const campaignSeed = DEFAULT_SEED + 2;
        const rng = new SeededRng(campaignSeed);
        const history: string[] = [];

        const contracts = await f.deployCompleteAvaxPortfolio(true);
        const portfolioMain = contracts.portfolioMain;
        const portfolioSub = contracts.portfolioSub;
        const adapter = contracts.avalancheYieldAdapter;
        const mockV3Pool = contracts.mockAaveV3Pool;
        const mockHub = contracts.mockAaveV4Hub;
        const mockSpoke = contracts.mockAaveV4Spoke;

        const AVAX = Utils.fromUtf8("AVAX");
        const USDT = Utils.fromUtf8("USDT");
        const USDC = Utils.fromUtf8("USDC");

        // Deploy WAVAX (for native AVAX <-> Aave V4 auto-wrap/unwrap), 6d USDT (Aave V3), and 6d USDC (BENQI)
        const wavax = await f.deployMockWrappedToken("WAVAX", 18);
        const usdt = await f.deployMockToken("USDT", 6);
        const usdc = await f.deployMockToken("USDC", 6);
        await f.addToken(portfolioMain, portfolioSub, usdt, 0.5);
        await f.addToken(portfolioMain, portfolioSub, usdc, 0.5);

        // 1) Protocol 1 (Aave V4): Route native AVAX (address(0)) -> Aave V4 Spoke/Hub (auto-wrapped via WAVAX)
        await mockSpoke.initReserve(wavax.address);
        await adapter.setWavax(wavax.address);
        await adapter.setAaveV4Token(ethers.constants.AddressZero);
        await portfolioMain.setYieldStakeBps(AVAX, 8000);

        // 2) Protocol 2 (Aave V3): Route 6-decimal USDT -> Aave V3 Pool (`aAvaUSDT`)
        const aAvaUsdtAddr = await f.addAvalancheAaveV3Market(
            portfolioMain,
            adapter,
            mockV3Pool,
            usdt,
            "Aave Avalanche USDT",
            "aAvaUSDT",
            8000
        );
        const aAvaUsdt = await ethers.getContractAt("MockToken", aAvaUsdtAddr);

        // 3) Protocol 3 (BENQI): Route 6-decimal USDC -> BENQI (`qiUSDC`)
        const mockQiUsdc = await f.addAvalancheBenqiMarket(
            portfolioMain,
            adapter,
            usdc,
            "BENQI USDC",
            "qiUSDC",
            8000
        );

        // Sanity-check that all 3 distinct venues are active simultaneously on the same AvalancheYieldAdapter
        expect((await adapter.tokenRoutes(ethers.constants.AddressZero)).venue).to.equal(2); // Venue.AAVE_V4
        expect((await adapter.tokenRoutes(usdt.address)).venue).to.equal(1); // Venue.AAVE_V3
        expect((await adapter.tokenRoutes(usdc.address)).venue).to.equal(3); // Venue.BENQI

        // Pre-mint generous host-wallet liquidity & approvals for traders and owner
        for (const tok of [usdt, usdc]) {
            await tok.mint(trader1.address, Utils.parseUnits("1000000", 6));
            await tok.mint(trader2.address, Utils.parseUnits("1000000", 6));
            await tok.mint(owner.address, Utils.parseUnits("1000000", 6));
            await tok.connect(trader1).approve(portfolioMain.address, ethers.constants.MaxUint256);
            await tok.connect(trader2).approve(portfolioMain.address, ethers.constants.MaxUint256);
            await tok.connect(owner).approve(portfolioMain.address, ethers.constants.MaxUint256);
        }
        await usdt.connect(owner).approve(mockV3Pool.address, ethers.constants.MaxUint256);
        await usdc.connect(owner).approve(mockQiUsdc.address, ethers.constants.MaxUint256);

        activeDeployments = [
            {
                label: "AVAX-TRIVENUE-V4-V3-BENQI-FUZZ",
                portfolioMain,
                portfolioSub,
                yieldAdapter: adapter,
            },
        ];

        const wavaxAssetId = await mockHub.tokenToAssetId(wavax.address);

        let withheldAvaxWavax = BigNumber.from(0);
        let withheldUsdtV3Cash = BigNumber.from(0);
        let withheldUsdcBenqiCash = BigNumber.from(0);

        type Campaign3Asset = "AVAX_V4" | "USDT_V3" | "USDC_BENQI";
        const ASSET_WEIGHTS: Array<{ weight: number; value: Campaign3Asset }> = [
            { weight: 34, value: "AVAX_V4" },
            { weight: 33, value: "USDT_V3" },
            { weight: 33, value: "USDC_BENQI" },
        ];

        console.log(
            `    [Fuzz Campaign 3 :: Avalanche Tri-Venue — AVAX(AaveV4) + USDT(AaveV3) + USDC(BENQI)] seed=${campaignSeed}, steps=${STEPS_PER_CAMPAIGN}`
        );

        for (let step = 1; step <= STEPS_PER_CAMPAIGN; step++) {
            const assetChoice = rng.weightedPick(ASSET_WEIGHTS);
            const isNativeV4 = assetChoice === "AVAX_V4";
            const isUsdtV3 = assetChoice === "USDT_V3";
            const sym = isNativeV4 ? AVAX : isUsdtV3 ? USDT : USDC;
            const symName = isNativeV4 ? "AVAX(V4)" : isUsdtV3 ? "USDT(V3)" : "USDC(BENQI)";
            const decimals = isNativeV4 ? 18 : 6;
            const erc20 = isUsdtV3 ? usdt : usdc;
            const tokenAddr = isNativeV4 ? ethers.constants.AddressZero : erc20.address;

            const trader = rng.pick([trader1, trader2]);
            const traderTag = trader.address === trader1.address ? "T1" : "T2";
            const action = rng.weightedPick(ACTION_WEIGHTS);

            const ctx: AuditAssetContext = {
                suite: `Fuzz-AvaxTriVenue(seed=${campaignSeed})`,
                portfolioMain,
                portfolioSub,
                yieldAdapter: adapter,
                hostSymbol: sym,
                underlyingAddress: tokenAddr,
                wrappedNativeAddress: isNativeV4 ? wavax.address : undefined,
                decimals,
                trader: trader.address,
            };

            let desc = `S${step}[${symName}:${action}]`;

            if (action === "DEPOSIT") {
                const wholeUnits = rng.nextInt(2, 45);
                desc += ` ${traderTag} deposits ${wholeUnits}`;
                await auditStep(desc, ctx, async () =>
                    isNativeV4
                        ? f.depositNative(portfolioMain, trader, String(wholeUnits))
                        : f.depositToken(portfolioMain, trader, erc20, 6, sym, String(wholeUnits))
                );
            } else if (action === "WITHDRAW_SMALL_IDLE" || action === "WITHDRAW_LARGE_SHORTFALL") {
                const subBal = (await portfolioSub.getBalance(trader.address, sym)).available;
                if (subBal.lte(Utils.parseUnits("1", decimals))) {
                    const wholeUnits = rng.nextInt(5, 30);
                    desc = `S${step}[${symName}:DEPOSIT_SEED] ${traderTag} deposits ${wholeUnits}`;
                    await auditStep(desc, ctx, async () =>
                        isNativeV4
                            ? f.depositNative(portfolioMain, trader, String(wholeUnits))
                            : f.depositToken(portfolioMain, trader, erc20, 6, sym, String(wholeUnits))
                    );
                } else {
                    const pct = action === "WITHDRAW_SMALL_IDLE" ? rng.nextInt(5, 22) : rng.nextInt(45, 95);
                    let withdrawRaw = subBal.mul(pct).div(100);
                    if (withdrawRaw.isZero()) withdrawRaw = subBal;
                    const humanStr = ethers.utils.formatUnits(withdrawRaw, decimals);

                    const pmBal = isNativeV4
                        ? await ethers.provider.getBalance(portfolioMain.address)
                        : await erc20.balanceOf(portfolioMain.address);
                    const fees = await portfolioMain.bridgeFeeCollected(sym);
                    const userIdle = pmBal.gt(fees) ? pmBal.sub(fees) : BigNumber.from(0);
                    const poolLiq = await adapter.getAvailableLiquidity(tokenAddr);
                    const maxDust = maxRoundingDust(decimals);

                    desc += ` ${traderTag} withdraws ${humanStr} (${pct}%)`;
                    if (withdrawRaw.gt(userIdle.add(poolLiq).add(maxDust))) {
                        desc += " [skip: host liquid backing < withdrawAmt]";
                    } else {
                        await auditStep(desc, ctx, () =>
                            f.withdrawToken(portfolioSub, trader, sym, decimals, humanStr)
                        );
                    }
                }
            } else if (action === "REBALANCE") {
                desc += ` keeper rebalanceYield`;
                await auditStep(desc, ctx, () => adapter.rebalanceYield(sym));
            } else if (action === "SET_STAKE_BPS") {
                const bps = rng.pick([0, 2500, 5000, 8000, 10000]);
                desc += ` admin setYieldStakeBps(${bps})`;
                await auditStep(desc, ctx, () => portfolioMain.setYieldStakeBps(sym, bps));
            } else if (action === "ACCRUE_YIELD") {
                const rawYield =
                    rng.nextFloat() < 0.35
                        ? BigNumber.from(rng.nextInt(1, 25))
                        : Utils.parseUnits(String(rng.nextInt(1, 5)), decimals);
                desc += ` pool accrues +${rawYield.toString()} raw yield`;
                if (isNativeV4) {
                    await wavax.connect(owner).deposit({ value: rawYield });
                    await wavax.connect(owner).approve(mockSpoke.address, rawYield);
                    await auditStep(desc, ctx, () =>
                        mockSpoke.connect(owner).accrueYield(wavax.address, adapter.address, rawYield)
                    );
                } else if (isUsdtV3) {
                    await auditStep(desc, ctx, () =>
                        mockV3Pool.connect(owner).accrueYield(usdt.address, adapter.address, rawYield)
                    );
                } else {
                    await auditStep(desc, ctx, () => mockQiUsdc.connect(owner).accrueYield(adapter.address, rawYield));
                }
            } else if (action === "HARVEST_YIELD") {
                const totalUnd = await adapter.callStatic.getTotalUnderlying(tokenAddr);
                const staked = await adapter.principalStaked(tokenAddr);
                const poolLiq = await adapter.getAvailableLiquidity(tokenAddr);
                desc += ` keeper harvestYield`;
                if (totalUnd.lte(staked.add(2)) || poolLiq.isZero()) {
                    desc += " [expect NoYieldAvailable]";
                    await expect(auditStep(desc, ctx, () => adapter.harvestYield(sym))).to.be.revertedWithCustomError(
                        adapter,
                        "NoYieldAvailable"
                    );
                } else {
                    await auditStep(desc, ctx, () => adapter.harvestYield(sym));
                }
            } else if (action === "IMPAIR_POOL_LIQUIDITY") {
                const curLiq = await adapter.getAvailableLiquidity(tokenAddr);
                if (curLiq.gt(0)) {
                    const drainPct = rng.pick([40, 75, 95, 100]);
                    const drainAmt = curLiq.mul(drainPct).div(100);
                    if (drainAmt.gt(0)) {
                        desc += ` drain ${drainPct}% pool cash (${drainAmt.toString()} raw)`;
                        if (isNativeV4) {
                            await mockHub.transferOut(wavaxAssetId, owner.address, drainAmt);
                            withheldAvaxWavax = withheldAvaxWavax.add(drainAmt);
                        } else if (isUsdtV3) {
                            await ethers.provider.send("hardhat_impersonateAccount", [aAvaUsdt.address]);
                            const aSigner = await ethers.getSigner(aAvaUsdt.address);
                            await f.setHardhatBalance(aSigner, Utils.toWei("1"));
                            await usdt.connect(aSigner).transfer(owner.address, drainAmt);
                            await f.setHardhatBalance(aSigner, BigNumber.from(0));
                            await ethers.provider.send("hardhat_stopImpersonatingAccount", [aAvaUsdt.address]);
                            withheldUsdtV3Cash = withheldUsdtV3Cash.add(drainAmt);
                        } else {
                            await ethers.provider.send("hardhat_impersonateAccount", [mockQiUsdc.address]);
                            const qSigner = await ethers.getSigner(mockQiUsdc.address);
                            await f.setHardhatBalance(qSigner, Utils.toWei("1"));
                            await usdc.connect(qSigner).transfer(owner.address, drainAmt);
                            await f.setHardhatBalance(qSigner, BigNumber.from(0));
                            await ethers.provider.send("hardhat_stopImpersonatingAccount", [mockQiUsdc.address]);
                            withheldUsdcBenqiCash = withheldUsdcBenqiCash.add(drainAmt);
                        }
                    }
                }
            } else if (action === "RESTORE_POOL_LIQUIDITY") {
                if (isNativeV4 && withheldAvaxWavax.gt(0)) {
                    desc += ` restore +${withheldAvaxWavax.toString()} wei WAVAX to Aave V4 Hub`;
                    await wavax.connect(owner).transfer(mockHub.address, withheldAvaxWavax);
                    withheldAvaxWavax = BigNumber.from(0);
                } else if (isUsdtV3 && withheldUsdtV3Cash.gt(0)) {
                    desc += ` restore +${withheldUsdtV3Cash.toString()} raw USDT to Aave V3 aAvaUSDT`;
                    await usdt.connect(owner).transfer(aAvaUsdt.address, withheldUsdtV3Cash);
                    withheldUsdtV3Cash = BigNumber.from(0);
                } else if (!isNativeV4 && !isUsdtV3 && withheldUsdcBenqiCash.gt(0)) {
                    desc += ` restore +${withheldUsdcBenqiCash.toString()} raw USDC to BENQI qiUSDC`;
                    await usdc.connect(owner).transfer(mockQiUsdc.address, withheldUsdcBenqiCash);
                    withheldUsdcBenqiCash = BigNumber.from(0);
                }
            } else if (action === "FUND_FEE_BUFFER") {
                const rawBuf = isNativeV4 ? Utils.toWei("0.1") : BigNumber.from(500);
                desc += ` admin fundBridgeFeeBuffer(${rawBuf.toString()})`;
                await auditStep(desc, ctx, () =>
                    isNativeV4
                        ? portfolioMain.fundBridgeFeeBuffer(AVAX, rawBuf, { value: rawBuf })
                        : portfolioMain.fundBridgeFeeBuffer(sym, rawBuf)
                );
            } else if (action === "COLLECT_FEES") {
                desc += ` admin collectBridgeFees`;
                await auditStep(desc, ctx, () => portfolioMain.collectBridgeFees([sym]));
            } else if (action === "UNWIND_PRINCIPAL") {
                desc += ` admin withdrawPrincipalToPortfolio`;
                await auditStep(desc, ctx, () => adapter.withdrawPrincipalToPortfolio(tokenAddr));
            } else if (action === "RECONCILE_PRINCIPAL") {
                desc += ` admin reconcilePrincipal`;
                await auditStep(desc, ctx, () => adapter.reconcilePrincipal(tokenAddr));
            }

            history.push(desc);
            await assertStepInvariantsOrDumpHistory(activeDeployments, campaignSeed, step, history);
        }

        // Terminal Full-Exit Solvency Proof across ALL 3 Protocols: Aave V4 (AVAX) + Aave V3 (USDT) + BENQI (USDC)
        if (withheldAvaxWavax.gt(0)) {
            await wavax.connect(owner).transfer(mockHub.address, withheldAvaxWavax);
        }
        if (withheldUsdtV3Cash.gt(0)) {
            await usdt.connect(owner).transfer(aAvaUsdt.address, withheldUsdtV3Cash);
        }
        if (withheldUsdcBenqiCash.gt(0)) {
            await usdc.connect(owner).transfer(mockQiUsdc.address, withheldUsdcBenqiCash);
        }

        for (const [sym, dec, addr] of [
            [AVAX, 18, ethers.constants.AddressZero],
            [USDT, 6, usdt.address],
            [USDC, 6, usdc.address],
        ] as Array<[string, number, string]>) {
            const und = await adapter.callStatic.getTotalUnderlying(addr);
            const stk = await adapter.principalStaked(addr);
            if (und.gt(stk.add(2))) {
                await adapter.harvestYield(sym);
            }
            for (const t of [trader1, trader2]) {
                const avail = (await portfolioSub.getBalance(t.address, sym)).available;
                if (avail.gt(0)) {
                    await f.withdrawToken(portfolioSub, t, sym, dec, ethers.utils.formatUnits(avail, dec));
                }
            }
            await portfolioMain.setYieldStakeBps(sym, 0);
            await adapter.withdrawPrincipalToPortfolio(addr);
            await portfolioMain.collectBridgeFees([sym]);

            expect(await adapter.principalStaked(addr)).to.equal(0);
            expect(await portfolioSub.tokenTotals(sym)).to.equal(0);
            expect(await portfolioMain.bridgeFeeCollected(sym)).to.equal(0);
        }

        // Verify zero residual wrapped or native AVAX is stranded in AvalancheYieldAdapter
        expect(await wavax.balanceOf(adapter.address)).to.equal(0);
        expect(await ethers.provider.getBalance(adapter.address)).to.equal(0);
    });
});
