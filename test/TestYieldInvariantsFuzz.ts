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
 * Exercises randomized multi-step state-machine transitions across all 3 lending protocol adapters:
 *   1) Avalanche C-Chain (`AvalancheYieldAdapter` -> BENQI `qiAVAX` native + `qiUSDC` 6-decimal ERC-20)
 *   2) Arbitrum One      (`AaveAdapter`           -> Aave V3 `aWETH` 18-decimal ERC-20)
 *   3) Base              (`AaveV4Adapter`         -> Aave V4 `Spoke`/`Hub` `WETHB` 18-decimal ERC-20)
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
                // Mix 1-wei / sub-dust yield and normal yield to stress 1-wei harvest cushion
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
                if (totalUnd.lte(staked.add(1)) || poolLiq.isZero()) {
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
            if (und.gt(stk.add(1))) {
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

    it("Campaign 2: Multi-Chain Aave V3 (Arbitrum WETH) + Aave V4 (Base WETHB) randomized lifecycle & full exit", async () => {
        const campaignSeed = DEFAULT_SEED + 1;
        const rng = new SeededRng(campaignSeed);
        const history: string[] = [];

        const mc = await f.deployCompleteMultiChainPortfolio(true);
        const { arbitrumChain, baseChain } = f.getChains();
        const portfolioSub = mc.portfolioSub;
        const inventoryManager = mc.inventoryManager;

        // Arbitrum (Aave V3)
        const portfolioArb = mc.portfolioArb.portfolioMain;
        const aaveV3Adapter = mc.portfolioArb.aaveAdapter!;
        const mockAavePool = mc.portfolioArb.mockAavePool!;
        const wethArb = mc.portfolioArb.wrappedNative!;
        const WETH = Utils.fromUtf8("WETH");
        const ETH = Utils.fromUtf8("ETH");
        await portfolioArb.setYieldStakeBps(WETH, 8000);
        const aWethAddr = (await mockAavePool.getReserveData(wethArb.address)).aTokenAddress;
        const aWeth = await ethers.getContractAt("MockToken", aWethAddr);

        // Base (Aave V4) — deploy MockAaveV4Hub + Spoke + AaveV4Adapter if not pre-wired on portfolioBase
        const portfolioBase = mc.portfolioBase.portfolioMain;
        const wethBase = mc.portfolioBase.wrappedNative!;
        const WETHB = Utils.fromUtf8("WETHB");
        const ETHB = Utils.fromUtf8("ETHB");

        let aaveV4Adapter: Contract = (mc.portfolioBase as any).aaveV4Adapter;
        let mockHub: Contract = (mc.portfolioBase as any).mockAaveV4Hub;
        let mockSpoke: Contract = (mc.portfolioBase as any).mockAaveV4Spoke;

        if (!aaveV4Adapter) {
            const HubFactory = await ethers.getContractFactory("MockAaveV4Hub");
            mockHub = await HubFactory.deploy();
            await mockHub.deployed();

            const SpokeFactory = await ethers.getContractFactory("MockAaveV4Spoke");
            mockSpoke = await SpokeFactory.deploy(mockHub.address);
            await mockSpoke.deployed();
            await mockSpoke.initReserve(wethBase.address);

            const { upgrades } = require("hardhat");
            const V4Factory = await ethers.getContractFactory("AaveV4Adapter");
            aaveV4Adapter = await upgrades.deployProxy(V4Factory, [portfolioBase.address, mockSpoke.address], {
                kind: "transparent",
            });
            await aaveV4Adapter.deployed();
            await aaveV4Adapter.setSupportedToken(wethBase.address, true);

            const curBaseAdapter = await portfolioBase.yieldAdapter();
            if (curBaseAdapter !== ethers.constants.AddressZero) {
                const oldAd = await ethers.getContractAt("BaseYieldAdapter", curBaseAdapter);
                await oldAd.withdrawPrincipalToPortfolio(wethBase.address);
            }
            await portfolioBase.setYieldAdapter(aaveV4Adapter.address);
        }
        await portfolioBase.setYieldStakeBps(WETHB, 8000);

        activeDeployments = [
            {
                label: "ARB-AAVE-V3",
                portfolioMain: portfolioArb,
                inventoryManager,
                yieldAdapter: aaveV3Adapter,
                chainListOrgId: arbitrumChain.chainListOrgId,
            },
            {
                label: "BASE-AAVE-V4",
                portfolioMain: portfolioBase,
                inventoryManager,
                yieldAdapter: aaveV4Adapter,
                chainListOrgId: baseChain.chainListOrgId,
            },
        ];

        let withheldArbWeth = BigNumber.from(0);
        let withheldBaseWeth = BigNumber.from(0);
        const wethBaseAssetId = await mockHub.tokenToAssetId(wethBase.address);

        console.log(
            `    [Fuzz Campaign 2 :: Aave V3 (Arb) + Aave V4 (Base)] seed=${campaignSeed}, steps=${STEPS_PER_CAMPAIGN}`
        );

        for (let step = 1; step <= STEPS_PER_CAMPAIGN; step++) {
            const useArb = rng.nextFloat() < 0.5;
            const pm = useArb ? portfolioArb : portfolioBase;
            const adapter = useArb ? aaveV3Adapter : aaveV4Adapter;
            const weth = useArb ? wethArb : wethBase;
            const hostSym = useArb ? WETH : WETHB;
            const subSym = useArb ? ETH : ETHB;
            const chainId = useArb ? arbitrumChain.chainListOrgId : baseChain.chainListOrgId;
            const symTag = useArb ? "ARB:WETH" : "BASE:WETHB";
            const symbolId = Utils.fromUtf8(`${useArb ? "WETH" : "WETHB"}${chainId}`);

            const trader = rng.pick([trader1, trader2]);
            const traderTag = trader.address === trader1.address ? "T1" : "T2";
            const action = rng.weightedPick(ACTION_WEIGHTS);

            const ctx: AuditAssetContext = {
                suite: `Fuzz-AaveV3V4(seed=${campaignSeed})`,
                portfolioMain: pm,
                portfolioSub,
                inventoryManager,
                yieldAdapter: adapter,
                hostSymbol: hostSym,
                subSymbol: subSym,
                symbolId,
                underlyingAddress: weth.address,
                decimals: 18,
                l1Decimals: 18,
                trader: trader.address,
            };

            let desc = `S${step}[${symTag}:${action}]`;

            if (action === "DEPOSIT") {
                const amt = rng.nextInt(2, 30);
                desc += ` ${traderTag} deposits ${amt} native -> wrapped`;
                await auditStep(desc, ctx, () => f.depositNative(pm, trader, String(amt)));
            } else if (action === "WITHDRAW_SMALL_IDLE" || action === "WITHDRAW_LARGE_SHORTFALL") {
                const subAvail = (await portfolioSub.getBalance(trader.address, subSym)).available;
                const invAvail = await inventoryManager.get(subSym, symbolId);
                const maxRedeemableOnChain = subAvail.lt(invAvail) ? subAvail : invAvail;

                if (maxRedeemableOnChain.lte(Utils.toWei("0.5"))) {
                    const amt = rng.nextInt(5, 25);
                    desc = `S${step}[${symTag}:DEPOSIT_SEED] ${traderTag} deposits ${amt}`;
                    await auditStep(desc, ctx, () => f.depositNative(pm, trader, String(amt)));
                } else {
                    const pct = action === "WITHDRAW_SMALL_IDLE" ? rng.nextInt(5, 22) : rng.nextInt(45, 95);
                    let withdrawRaw = maxRedeemableOnChain.mul(pct).div(100);
                    if (withdrawRaw.isZero()) withdrawRaw = maxRedeemableOnChain;
                    const humanStr = ethers.utils.formatEther(withdrawRaw);

                    const pmBal = await weth.balanceOf(pm.address);
                    const fees = await pm.bridgeFeeCollected(hostSym);
                    const userIdle = pmBal.gt(fees) ? pmBal.sub(fees) : BigNumber.from(0);
                    const poolLiq = await adapter.getAvailableLiquidity(weth.address);
                    const maxDust = maxRoundingDust(18);

                    desc += ` ${traderTag} withdraws ${humanStr} (${pct}%)`;
                    if (withdrawRaw.gt(userIdle.add(poolLiq).add(maxDust))) {
                        // Insufficient liquid host backing (e.g., pool cash drained): skip Subnet burn so Subnet & Host stay 1:1
                        desc += " [skip: host liquid backing < withdrawAmt]";
                    } else {
                        await auditStep(desc, ctx, () =>
                            f.withdrawTokenToDst(portfolioSub, trader, subSym, 18, humanStr, chainId)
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
                        : Utils.toWei(String(rng.nextInt(1, 4)));
                desc += ` accrue +${rawYield.toString()} wei yield`;
                await weth.connect(owner).deposit({ value: rawYield });
                if (useArb) {
                    await weth.connect(owner).approve(mockAavePool.address, rawYield);
                    await auditStep(desc, ctx, () =>
                        mockAavePool.connect(owner).accrueYield(weth.address, adapter.address, rawYield)
                    );
                } else {
                    await weth.connect(owner).approve(mockSpoke.address, rawYield);
                    await auditStep(desc, ctx, () =>
                        mockSpoke.connect(owner).accrueYield(weth.address, adapter.address, rawYield)
                    );
                }
            } else if (action === "HARVEST_YIELD") {
                const totalUnd = await adapter.callStatic.getTotalUnderlying(weth.address);
                const staked = await adapter.principalStaked(weth.address);
                const poolLiq = await adapter.getAvailableLiquidity(weth.address);
                desc += ` keeper harvestYield`;
                if (totalUnd.lte(staked.add(1)) || poolLiq.isZero()) {
                    desc += " [expect NoYieldAvailable]";
                    await expect(auditStep(desc, ctx, () => adapter.harvestYield(hostSym))).to.be.revertedWithCustomError(
                        adapter,
                        "NoYieldAvailable"
                    );
                } else {
                    await auditStep(desc, ctx, () => adapter.harvestYield(hostSym));
                }
            } else if (action === "IMPAIR_POOL_LIQUIDITY") {
                const curLiq = await adapter.getAvailableLiquidity(weth.address);
                if (curLiq.gt(0)) {
                    const drainPct = rng.pick([50, 85, 100]);
                    const drainAmt = curLiq.mul(drainPct).div(100);
                    if (drainAmt.gt(0)) {
                        desc += ` drain ${drainPct}% pool cash (${drainAmt.toString()} wei)`;
                        if (useArb) {
                            await ethers.provider.send("hardhat_impersonateAccount", [aWeth.address]);
                            const aSigner = await ethers.getSigner(aWeth.address);
                            await f.setHardhatBalance(aSigner, Utils.toWei("1"));
                            await weth.connect(aSigner).transfer(owner.address, drainAmt);
                            await f.setHardhatBalance(aSigner, BigNumber.from(0));
                            await ethers.provider.send("hardhat_stopImpersonatingAccount", [aWeth.address]);
                            withheldArbWeth = withheldArbWeth.add(drainAmt);
                        } else {
                            await mockHub.transferOut(wethBaseAssetId, owner.address, drainAmt);
                            withheldBaseWeth = withheldBaseWeth.add(drainAmt);
                        }
                    }
                }
            } else if (action === "RESTORE_POOL_LIQUIDITY") {
                if (useArb && withheldArbWeth.gt(0)) {
                    desc += ` restore +${withheldArbWeth.toString()} wei Arb aWETH cash`;
                    await weth.connect(owner).transfer(aWeth.address, withheldArbWeth);
                    withheldArbWeth = BigNumber.from(0);
                } else if (!useArb && withheldBaseWeth.gt(0)) {
                    desc += ` restore +${withheldBaseWeth.toString()} wei Base Hub cash`;
                    await weth.connect(owner).transfer(mockHub.address, withheldBaseWeth);
                    withheldBaseWeth = BigNumber.from(0);
                }
            } else if (action === "FUND_FEE_BUFFER") {
                const buf = BigNumber.from(1000);
                await weth.connect(owner).deposit({ value: buf });
                await weth.connect(owner).approve(pm.address, buf);
                desc += ` admin fundBridgeFeeBuffer(${buf.toString()} wei)`;
                await auditStep(desc, ctx, () => pm.fundBridgeFeeBuffer(hostSym, buf));
            } else if (action === "COLLECT_FEES") {
                desc += ` admin collectBridgeFees`;
                await auditStep(desc, ctx, () => pm.collectBridgeFees([hostSym]));
            } else if (action === "UNWIND_PRINCIPAL") {
                desc += ` admin withdrawPrincipalToPortfolio`;
                await auditStep(desc, ctx, () => adapter.withdrawPrincipalToPortfolio(weth.address));
            } else if (action === "RECONCILE_PRINCIPAL") {
                desc += ` admin reconcilePrincipal`;
                await auditStep(desc, ctx, () => adapter.reconcilePrincipal(weth.address));
            }

            history.push(desc);
            await assertStepInvariantsOrDumpHistory(activeDeployments, campaignSeed, step, history);
        }

        // Terminal Full-Exit Solvency Proof on both Arbitrum (Aave V3) and Base (Aave V4)
        if (withheldArbWeth.gt(0)) {
            await wethArb.connect(owner).transfer(aWeth.address, withheldArbWeth);
        }
        if (withheldBaseWeth.gt(0)) {
            await wethBase.connect(owner).transfer(mockHub.address, withheldBaseWeth);
        }

        for (const [pm, adapter, weth, hostSym, subSym, chainId] of [
            [portfolioArb, aaveV3Adapter, wethArb, WETH, ETH, arbitrumChain.chainListOrgId],
            [portfolioBase, aaveV4Adapter, wethBase, WETHB, ETHB, baseChain.chainListOrgId],
        ] as Array<[Contract, Contract, Contract, string, string, number]>) {
            const und = await adapter.callStatic.getTotalUnderlying(weth.address);
            const stk = await adapter.principalStaked(weth.address);
            if (und.gt(stk.add(1))) {
                await adapter.harvestYield(hostSym);
            }
            for (const t of [trader1, trader2]) {
                const avail = (await portfolioSub.getBalance(t.address, subSym)).available;
                if (avail.gt(0)) {
                    await f.withdrawTokenToDst(
                        portfolioSub,
                        t,
                        subSym,
                        18,
                        ethers.utils.formatEther(avail),
                        chainId
                    );
                }
            }
            await pm.setYieldStakeBps(hostSym, 0);
            await adapter.withdrawPrincipalToPortfolio(weth.address);
            await pm.collectBridgeFees([hostSym]);

            expect(await adapter.principalStaked(weth.address)).to.equal(0);
            expect(await pm.bridgeFeeCollected(hostSym)).to.equal(0);
            expect(await weth.balanceOf(pm.address)).to.equal(0);
        }
    });

    it("Campaign 3: Avalanche Dual-Backend — Aave V4 (Native AVAX 18d wrap/unwrap + USDT 6d) & BENQI (USDC 6d)", async () => {
        const campaignSeed = DEFAULT_SEED + 2;
        const rng = new SeededRng(campaignSeed);
        const history: string[] = [];

        const contracts = await f.deployCompleteAvaxPortfolio(true);
        const portfolioMain = contracts.portfolioMain;
        const portfolioSub = contracts.portfolioSub;
        const adapter = contracts.avalancheYieldAdapter;
        const mockHub = contracts.mockAaveV4Hub;
        const mockSpoke = contracts.mockAaveV4Spoke;

        const AVAX = Utils.fromUtf8("AVAX");
        const USDT = Utils.fromUtf8("USDT");
        const USDC = Utils.fromUtf8("USDC");

        // Deploy WAVAX (for native AVAX <-> Aave V4 auto-wrap/unwrap), 6d USDT (Aave V4), and 6d USDC (BENQI)
        const wavax = await f.deployMockWrappedToken("WAVAX", 18);
        const usdt = await f.deployMockToken("USDT", 6);
        const usdc = await f.deployMockToken("USDC", 6);
        await f.addToken(portfolioMain, portfolioSub, usdt, 0.5);
        await f.addToken(portfolioMain, portfolioSub, usdc, 0.5);

        // 1) Route native AVAX (address(0)) from default BENQI qiAVAX -> Aave V4 (auto-wrapped via WAVAX)
        await mockSpoke.initReserve(wavax.address);
        await adapter.setWavax(wavax.address);
        await adapter.setAaveV4Token(ethers.constants.AddressZero);
        await portfolioMain.setYieldStakeBps(AVAX, 8000);

        // 2) Route 6-decimal USDT -> Aave V4
        await f.addAvalancheAaveV4Market(portfolioMain, adapter, mockSpoke, usdt, 8000);

        // 3) Route 6-decimal USDC -> BENQI
        const mockQiUsdc = await f.addAvalancheBenqiMarket(
            portfolioMain,
            adapter,
            usdc,
            "BENQI USDC",
            "qiUSDC",
            8000
        );

        // Pre-mint generous host-wallet liquidity & approvals for traders and owner
        for (const tok of [usdt, usdc]) {
            await tok.mint(trader1.address, Utils.parseUnits("1000000", 6));
            await tok.mint(trader2.address, Utils.parseUnits("1000000", 6));
            await tok.mint(owner.address, Utils.parseUnits("1000000", 6));
            await tok.connect(trader1).approve(portfolioMain.address, ethers.constants.MaxUint256);
            await tok.connect(trader2).approve(portfolioMain.address, ethers.constants.MaxUint256);
            await tok.connect(owner).approve(portfolioMain.address, ethers.constants.MaxUint256);
        }
        await usdt.connect(owner).approve(mockSpoke.address, ethers.constants.MaxUint256);
        await usdc.connect(owner).approve(mockQiUsdc.address, ethers.constants.MaxUint256);

        activeDeployments = [
            {
                label: "AVAX-DUAL-V4-BENQI-FUZZ",
                portfolioMain,
                portfolioSub,
                yieldAdapter: adapter,
            },
        ];

        const wavaxAssetId = await mockHub.tokenToAssetId(wavax.address);
        const usdtAssetId = await mockHub.tokenToAssetId(usdt.address);

        let withheldAvaxWavax = BigNumber.from(0);
        let withheldUsdtPoolCash = BigNumber.from(0);
        let withheldUsdcPoolCash = BigNumber.from(0);

        type Campaign3Asset = "AVAX_V4" | "USDT_V4" | "USDC_BENQI";
        const ASSET_WEIGHTS: Array<{ weight: number; value: Campaign3Asset }> = [
            { weight: 40, value: "AVAX_V4" },
            { weight: 35, value: "USDT_V4" },
            { weight: 25, value: "USDC_BENQI" },
        ];

        console.log(
            `    [Fuzz Campaign 3 :: Avalanche AaveV4 (AVAX+USDT) + BENQI (USDC)] seed=${campaignSeed}, steps=${STEPS_PER_CAMPAIGN}`
        );

        for (let step = 1; step <= STEPS_PER_CAMPAIGN; step++) {
            const assetChoice = rng.weightedPick(ASSET_WEIGHTS);
            const isNative = assetChoice === "AVAX_V4";
            const isAaveV4 = assetChoice === "AVAX_V4" || assetChoice === "USDT_V4";
            const sym = isNative ? AVAX : assetChoice === "USDT_V4" ? USDT : USDC;
            const symName = isNative ? "AVAX(V4)" : assetChoice === "USDT_V4" ? "USDT(V4)" : "USDC(BENQI)";
            const decimals = isNative ? 18 : 6;
            const erc20 = assetChoice === "USDT_V4" ? usdt : usdc;
            const tokenAddr = isNative ? ethers.constants.AddressZero : erc20.address;

            const trader = rng.pick([trader1, trader2]);
            const traderTag = trader.address === trader1.address ? "T1" : "T2";
            const action = rng.weightedPick(ACTION_WEIGHTS);

            const ctx: AuditAssetContext = {
                suite: `Fuzz-AvaxDual(seed=${campaignSeed})`,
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
                desc += ` ${traderTag} deposits ${wholeUnits}`;
                await auditStep(desc, ctx, async () =>
                    isNative
                        ? f.depositNative(portfolioMain, trader, String(wholeUnits))
                        : f.depositToken(portfolioMain, trader, erc20, 6, sym, String(wholeUnits))
                );
            } else if (action === "WITHDRAW_SMALL_IDLE" || action === "WITHDRAW_LARGE_SHORTFALL") {
                const subBal = (await portfolioSub.getBalance(trader.address, sym)).available;
                if (subBal.lte(Utils.parseUnits("1", decimals))) {
                    const wholeUnits = rng.nextInt(5, 30);
                    desc = `S${step}[${symName}:DEPOSIT_SEED] ${traderTag} deposits ${wholeUnits}`;
                    await auditStep(desc, ctx, async () =>
                        isNative
                            ? f.depositNative(portfolioMain, trader, String(wholeUnits))
                            : f.depositToken(portfolioMain, trader, erc20, 6, sym, String(wholeUnits))
                    );
                } else {
                    const pct = action === "WITHDRAW_SMALL_IDLE" ? rng.nextInt(5, 22) : rng.nextInt(45, 95);
                    let withdrawRaw = subBal.mul(pct).div(100);
                    if (withdrawRaw.isZero()) withdrawRaw = subBal;
                    const humanStr = ethers.utils.formatUnits(withdrawRaw, decimals);

                    const pmBal = isNative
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
                if (isNative) {
                    await wavax.connect(owner).deposit({ value: rawYield });
                    await wavax.connect(owner).approve(mockSpoke.address, rawYield);
                    await auditStep(desc, ctx, () =>
                        mockSpoke.connect(owner).accrueYield(wavax.address, adapter.address, rawYield)
                    );
                } else if (isAaveV4) {
                    await auditStep(desc, ctx, () =>
                        mockSpoke.connect(owner).accrueYield(usdt.address, adapter.address, rawYield)
                    );
                } else {
                    await auditStep(desc, ctx, () => mockQiUsdc.connect(owner).accrueYield(adapter.address, rawYield));
                }
            } else if (action === "HARVEST_YIELD") {
                const totalUnd = await adapter.callStatic.getTotalUnderlying(tokenAddr);
                const staked = await adapter.principalStaked(tokenAddr);
                const poolLiq = await adapter.getAvailableLiquidity(tokenAddr);
                desc += ` keeper harvestYield`;
                if (totalUnd.lte(staked.add(1)) || poolLiq.isZero()) {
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
                        if (isNative) {
                            await mockHub.transferOut(wavaxAssetId, owner.address, drainAmt);
                            withheldAvaxWavax = withheldAvaxWavax.add(drainAmt);
                        } else if (isAaveV4) {
                            await mockHub.transferOut(usdtAssetId, owner.address, drainAmt);
                            withheldUsdtPoolCash = withheldUsdtPoolCash.add(drainAmt);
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
                if (isNative && withheldAvaxWavax.gt(0)) {
                    desc += ` restore +${withheldAvaxWavax.toString()} wei WAVAX to Hub`;
                    await wavax.connect(owner).transfer(mockHub.address, withheldAvaxWavax);
                    withheldAvaxWavax = BigNumber.from(0);
                } else if (isAaveV4 && !isNative && withheldUsdtPoolCash.gt(0)) {
                    desc += ` restore +${withheldUsdtPoolCash.toString()} raw USDT to Hub`;
                    await usdt.connect(owner).transfer(mockHub.address, withheldUsdtPoolCash);
                    withheldUsdtPoolCash = BigNumber.from(0);
                } else if (!isAaveV4 && withheldUsdcPoolCash.gt(0)) {
                    desc += ` restore +${withheldUsdcPoolCash.toString()} raw USDC to qiUSDC`;
                    await usdc.connect(owner).transfer(mockQiUsdc.address, withheldUsdcPoolCash);
                    withheldUsdcPoolCash = BigNumber.from(0);
                }
            } else if (action === "FUND_FEE_BUFFER") {
                const rawBuf = isNative ? Utils.toWei("0.1") : BigNumber.from(500);
                desc += ` admin fundBridgeFeeBuffer(${rawBuf.toString()})`;
                await auditStep(desc, ctx, () =>
                    isNative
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

        // Terminal Full-Exit Solvency Proof across Aave V4 (AVAX + USDT) & BENQI (USDC)
        if (withheldAvaxWavax.gt(0)) {
            await wavax.connect(owner).transfer(mockHub.address, withheldAvaxWavax);
        }
        if (withheldUsdtPoolCash.gt(0)) {
            await usdt.connect(owner).transfer(mockHub.address, withheldUsdtPoolCash);
        }
        if (withheldUsdcPoolCash.gt(0)) {
            await usdc.connect(owner).transfer(mockQiUsdc.address, withheldUsdcPoolCash);
        }

        for (const [sym, dec, addr] of [
            [AVAX, 18, ethers.constants.AddressZero],
            [USDT, 6, usdt.address],
            [USDC, 6, usdc.address],
        ] as Array<[string, number, string]>) {
            const und = await adapter.callStatic.getTotalUnderlying(addr);
            const stk = await adapter.principalStaked(addr);
            if (und.gt(stk.add(1))) {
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
