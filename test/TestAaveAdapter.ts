/**
 * Dexalot AaveAdapter (Aave V3 — Arbitrum One) Test Suite
 *
 * Tests AaveAdapter ERC-20 (WETH & USDT) staking, rebasing aToken yield harvesting, keeper
 * rebalancing, FIFO idle-first shortfall redemptions, rewards claiming, and InventoryManager backing.
 *
 * ============================================================================
 * HOW TO RUN & VALIDATE AUDIT TRACES + GLOBAL INVARIANTS
 * ============================================================================
 * 1. Standard run (global `afterEach` protocol invariants run silently on every test):
 *      npx hardhat test ./test/TestAaveAdapter.ts
 *
 * 2. Full state-delta & invariant audit trace (prints per-step delta boxes + `afterEach`
 *    summaries to stdout and writes `coverage/audit-trace.md` & `coverage/audit-trace.jsonl`):
 *      AUDIT_TRACE=true npx hardhat test ./test/TestAaveAdapter.ts
 *
 * 3. Verbose debug logs (existing `debugLog` output + audit boxes):
 *      TEST_DEBUG=true npx hardhat test ./test/TestAaveAdapter.ts
 *
 * 4. Non-strict diagnostic mode (logs invariant violations as warnings without failing tests):
 *      AUDIT_TRACE=true AUDIT_STRICT=false npx hardhat test ./test/TestAaveAdapter.ts
 *
 * WHAT IS VALIDATED AUTOMATICALLY AFTER EVERY TEST (`registerGlobalInvariantHooks`):
 *   - Solvency / Backing: `(pmUserIdle + principalStaked)` backs Subnet `tokenTotals` /
 *     `InventoryManager` within `UtilsLibrary.maxRoundingDust(decimals)`, and
 *     `principalStaked <= totalUnderlying + maxRoundingDust(decimals)`.
 *   - Zero Stranded Adapter Balance: YieldAdapter holds `0` idle underlying & `0` WAVAX at rest.
 *   - Allowance Hygiene: `PM -> Adapter` allowance is `0` when `yieldStakeBps == 0`, and
 *     `Adapter -> LendingPool/Spoke/qiToken` allowance is `0` at rest.
 *   - Share-Registry Sync: `supportedATokens[]` / `supportedQiTokens[]` have zero duplicates
 *     and stay 1:1 synced with `isAToken` / `isQiToken`.
 *
 * HOW TO REVIEW RESULTS:
 *   - Confirm every test prints `[Global Invariants :: PASS]` with no `INVARIANT_*` flags.
 *   - Inspect `coverage/audit-trace.md` for step-by-step Before/After/Delta (Δ) tables,
 *     decoded events (`PM.`, `PSub.`, `Adapter.`, `InvMgr.`), and any `NOTICE_SILENT_CATCH`
 *     or `NOTICE_YIELD_WITHDRAW_FAILED_EVENT` notices.
 * ============================================================================
 */

import Utils from "./utils";

import { SignerWithAddress } from "@nomiclabs/hardhat-ethers/signers";

import {
    AaveAdapter,
    InventoryManager,
    MockAaveV3Pool,
    MockToken,
    MockWrappedToken,
    PortfolioMain,
    PortfolioSub,
} from "../typechain-types";
import * as f from "./MakeTestSuite";
import { auditStep, AuditAssetContext, markSyntheticDriftTest, registerGlobalInvariantHooks } from "./helpers/AuditTracer";

import { expect } from "chai";
import { ethers, upgrades } from "hardhat";
import { BigNumber } from "ethers";

const DEBUG = process.env.TEST_DEBUG === "true" || process.env.DEBUG === "1";
// RUN : AUDIT_TRACE=true npx hardhat test ./test/TestAaveAdapter.ts
const debugLog = (...args: any[]) => {
    if (DEBUG) console.log(...args);
};
const fmt = (v: BigNumber, dec = 18) => `${ethers.utils.formatUnits(v, dec)} (${v.toString()} raw)`;

describe("AaveAdapter", () => {
    let portfolioArb: PortfolioMain;
    let portfolioSub: PortfolioSub;
    let inventoryManager: InventoryManager;
    let arbChainListOrgId: number;

    let aaveAdapter: AaveAdapter;
    let mockAavePool: MockAaveV3Pool;
    let weth: MockWrappedToken;
    let aWeth: MockToken;
    let aUsdt: MockToken;
    let USDTArb: MockToken;

    let owner: SignerWithAddress;
    let admin: SignerWithAddress;
    let trader1: SignerWithAddress;
    let other1: SignerWithAddress;

    const token_decimals = 6;
    const WETH = Utils.fromUtf8("WETH");
    const ETH = Utils.fromUtf8("ETH");
    const USDT = Utils.fromUtf8("USDT");

    // Helper to simulate Aave V3 rebasing yield by impersonating MockAaveV3Pool to mint aTokens
    const accrueAaveYield = async (aToken: MockToken, recipient: string, amount: any) => {
        await ethers.provider.send("hardhat_impersonateAccount", [mockAavePool.address]);
        const poolSigner = await ethers.getSigner(mockAavePool.address);
        await f.setHardhatBalance(poolSigner, Utils.toWei("1"));
        await aToken.connect(poolSigner).mint(recipient, amount);
        await ethers.provider.send("hardhat_stopImpersonatingAccount", [mockAavePool.address]);
    };

    before(async function () {
        const {
            owner: owner1,
            admin: admin1,
            trader1: t1,
            other1: o1,
        } = await f.getAccounts();
        owner = owner1;
        admin = admin1;
        trader1 = t1;
        other1 = o1;
    });

    beforeEach(async function () {
        const portfolioContracts = await f.deployCompleteMultiChainPortfolio(true);
        portfolioArb = portfolioContracts.portfolioArb.portfolioMain;
        portfolioSub = portfolioContracts.portfolioSub;
        inventoryManager = portfolioContracts.inventoryManager;
        arbChainListOrgId = f.getChains().arbitrumChain.chainListOrgId;

        if (!portfolioContracts.portfolioArb.wrappedNative || !portfolioContracts.portfolioBase.wrappedNative
            || !portfolioContracts.portfolioArb.aaveAdapter || !portfolioContracts.portfolioArb.mockAavePool) {
            throw new Error("Arbitrum/Base portfolio must have wrappedNative & Aave deployed");
        }
        aaveAdapter = portfolioContracts.portfolioArb.aaveAdapter;
        mockAavePool = portfolioContracts.portfolioArb.mockAavePool;

        weth = portfolioContracts.portfolioArb.wrappedNative!;

        // Enable 80% Aave staking for WETH on Arbitrum (set gasSwapRatio to 0.01 WETH so minDeposit * 50 = 0.95 WETH) and cache aWETH
        await portfolioArb.setBridgeParam(WETH, 0, Utils.toWei("0.01"), false);
        await portfolioArb.setYieldStakeBps(WETH, 8000);
        const aWethAddr = (await mockAavePool.getReserveData(weth.address)).aTokenAddress;
        aWeth = await ethers.getContractAt("MockToken", aWethAddr);

        // Deploy & register USDT on Arbitrum PortfolioMain/Sub and Aave V3 (aArbUSDT)
        USDTArb = await f.deployMockToken("USDT", token_decimals);
        await f.addToken(portfolioArb, portfolioSub, USDTArb, 0.5, 0, true, 0, "USDT");
        const aUsdtAddr = await f.addAaveTokenMarket(
            portfolioArb,
            aaveAdapter,
            mockAavePool,
            USDTArb,
            "Aave Arbitrum USDT",
            "aArbUSDT",
            8000
        );
        aUsdt = await ethers.getContractAt("MockToken", aUsdtAddr);
    });

    // Global afterEach invariant hook across all Arbitrum PortfolioMain tokens & AaveAdapter
    registerGlobalInvariantHooks(() => ({
        label: "ARB-AAVE-V3",
        portfolioMain: portfolioArb,
        inventoryManager,
        yieldAdapter: aaveAdapter,
        chainListOrgId: arbChainListOrgId,
    }));

    const wethCtx = (traderAddr = trader1.address): AuditAssetContext => ({
        portfolioMain: portfolioArb,
        portfolioSub,
        inventoryManager,
        yieldAdapter: aaveAdapter,
        hostSymbol: WETH,
        subSymbol: ETH,
        symbolId: Utils.fromUtf8("WETH" + arbChainListOrgId),
        underlyingAddress: weth.address,
        decimals: 18,
        trader: traderAddr,
    });

    const usdtCtx = (traderAddr = trader1.address): AuditAssetContext => ({
        portfolioMain: portfolioArb,
        portfolioSub,
        inventoryManager,
        yieldAdapter: aaveAdapter,
        hostSymbol: USDT,
        subSymbol: USDT,
        symbolId: Utils.fromUtf8("USDT" + arbChainListOrgId),
        underlyingAddress: USDTArb.address,
        decimals: token_decimals,
        trader: traderAddr,
    });

    it("Should enforce initialization, admin, role management, and pause guards", async () => {
        debugLog("\n=== [Aave Test 1] Initialization, Admin, Role Management & Pause Guards ===");
        const addressesProviderAddr = await aaveAdapter.addressesProvider();

        await expect(
            aaveAdapter.initialize(portfolioArb.address, addressesProviderAddr)
        ).to.be.reverted;

        const AaveAdapterFactory = await ethers.getContractFactory("AaveAdapter");
        await expect(
            upgrades.deployProxy(
                AaveAdapterFactory,
                [ethers.constants.AddressZero, addressesProviderAddr],
                { kind: "transparent" }
            )
        ).to.be.revertedWithCustomError(aaveAdapter, "ZeroAddress");
        await expect(
            upgrades.deployProxy(
                AaveAdapterFactory,
                [portfolioArb.address, ethers.constants.AddressZero],
                { kind: "transparent" }
            )
        ).to.be.revertedWithCustomError(aaveAdapter, "ZeroAddress");

        const MockProviderFactory = await ethers.getContractFactory("MockPoolAddressesProvider");
        const zeroPoolProvider = await MockProviderFactory.deploy(ethers.constants.AddressZero, ethers.constants.AddressZero);
        await expect(
            upgrades.deployProxy(
                AaveAdapterFactory,
                [portfolioArb.address, zeroPoolProvider.address],
                { kind: "transparent" }
            )
        ).to.be.revertedWithCustomError(aaveAdapter, "ZeroAddress");

        const MockRewardsFactory = await ethers.getContractFactory("MockAaveRewardsController");
        const mockRewards = await MockRewardsFactory.deploy();
        const customProvider = await MockProviderFactory.deploy(mockAavePool.address, mockRewards.address);
        const wiredAdapter = (await upgrades.deployProxy(
            AaveAdapterFactory,
            [portfolioArb.address, customProvider.address],
            { kind: "transparent" }
        )) as AaveAdapter;
        expect(await wiredAdapter.rewardsController()).to.equal(mockRewards.address);
        debugLog("1.1 Initializer guards & INCENTIVES_CONTROLLER wiring verified ->", await wiredAdapter.rewardsController());

        const adminRole = await aaveAdapter.DEFAULT_ADMIN_ROLE();
        const keeperRole = await aaveAdapter.KEEPER_ROLE();
        await expect(aaveAdapter.revokeRole(adminRole, ethers.constants.AddressZero))
            .to.be.revertedWithCustomError(aaveAdapter, "ZeroAddress");

        await aaveAdapter.grantRole(adminRole, admin.address);
        await aaveAdapter.revokeRole(adminRole, admin.address);
        await aaveAdapter.grantRole(keeperRole, other1.address);

        await expect(aaveAdapter.connect(trader1).setPortfolioMain(other1.address)).to.be.reverted;
        await expect(aaveAdapter.connect(trader1).setSupportedToken(weth.address, false)).to.be.reverted;
        await expect(aaveAdapter.connect(trader1).pause()).to.be.reverted;
        await expect(aaveAdapter.setPortfolioMain(ethers.constants.AddressZero))
            .to.be.revertedWithCustomError(aaveAdapter, "ZeroAddress");

        await expect(aaveAdapter.connect(trader1).onWithdraw(weth.address, 100))
            .to.be.revertedWithCustomError(aaveAdapter, "UnauthorizedCaller");
        await expect(
            portfolioArb.connect(trader1).creditYieldToBridgeFees(WETH, 100)
        ).to.be.revertedWithCustomError(portfolioArb, "OnlyAdmin");

        // Vault Buffer: 100 ETH deposit stays idle as 100 WETH until keeper calls rebalanceYield(WETH)
        await f.depositNative(portfolioArb, trader1, "100");
        debugLog(
            "1.2a After 100 ETH deposit (before rebalance) -> staked:",
            fmt(await aaveAdapter.principalStaked(weth.address)),
            "| idleWeth:",
            fmt(await weth.balanceOf(portfolioArb.address))
        );
        expect(await aaveAdapter.principalStaked(weth.address)).to.equal(0);
        expect(await weth.balanceOf(portfolioArb.address)).to.equal(Utils.toWei("100"));

        await aaveAdapter.connect(other1).rebalanceYield(WETH);
        debugLog(
            "1.2b After keeper rebalanceYield(WETH) -> staked:",
            fmt(await aaveAdapter.principalStaked(weth.address)),
            "| idleWeth:",
            fmt(await weth.balanceOf(portfolioArb.address))
        );
        expect(await aaveAdapter.principalStaked(weth.address)).to.equal(Utils.toWei("80"));

        await aaveAdapter.pause();
        expect(await aaveAdapter.paused()).to.be.true;
        await expect(aaveAdapter.connect(other1).rebalanceYield(WETH)).to.be.reverted;
        await expect(aaveAdapter.connect(other1).harvestYield(WETH)).to.be.reverted;

        // Paused 50 ETH withdraw (> 20 WETH idle -> 30 WETH shortfall redeemed from Aave)
        await f.withdrawTokenToDst(portfolioSub, trader1, ETH, 18, "50", f.getChains().arbitrumChain.chainListOrgId);
        debugLog(
            "1.3 Paused 50 ETH withdraw (shortfall=30) -> staked:",
            fmt(await aaveAdapter.principalStaked(weth.address)),
            "| idleWeth:",
            fmt(await weth.balanceOf(portfolioArb.address))
        );
        expect(await aaveAdapter.principalStaked(weth.address)).to.equal(Utils.toWei("50"));
        expect(await weth.balanceOf(portfolioArb.address)).to.equal(0);

        await aaveAdapter.unpause();
        expect(await aaveAdapter.paused()).to.be.false;
    });

    it("Should validate Aave reserve configuration, principalStaked guard, and zero/insufficient withdrawal guards", async () => {
        debugLog("\n=== [Aave Test 2] Reserve Config, principalStaked Guard & Withdrawal Validation ===");
        const unconfiguredToken = await f.deployMockToken("UNCFG", 18);

        expect(await aaveAdapter.isTokenSupported(unconfiguredToken.address)).to.be.false;
        expect(await aaveAdapter.getTotalUnderlying(unconfiguredToken.address)).to.equal(0);
        expect(await aaveAdapter.getAvailableLiquidity(unconfiguredToken.address)).to.equal(0);
        expect(await aaveAdapter.callStatic.getAccruedYield(unconfiguredToken.address)).to.equal(0);

        await expect(aaveAdapter.setSupportedToken(ethers.constants.AddressZero, true))
            .to.be.revertedWithCustomError(aaveAdapter, "InvalidMarketConfiguration");
        await expect(aaveAdapter.setSupportedToken(unconfiguredToken.address, true))
            .to.be.revertedWithCustomError(aaveAdapter, "InvalidMarketConfiguration");

        await auditStep("2.0 Deposit 100 ETH -> idle WETH", wethCtx(), async () =>
            f.depositNative(portfolioArb, trader1, "100")
        );
        await auditStep("2.1 Keeper rebalanceYield(WETH) at 8000 bps", wethCtx(), async () =>
            aaveAdapter.rebalanceYield(WETH)
        );
        debugLog("2.1 Deposited & rebalanced 100 ETH -> staked:", fmt(await aaveAdapter.principalStaked(weth.address)));
        expect(await aaveAdapter.principalStaked(weth.address)).to.equal(Utils.toWei("80"));
        await expect(aaveAdapter.setSupportedToken(weth.address, false))
            .to.be.revertedWithCustomError(aaveAdapter, "InvalidMarketConfiguration");

        await aaveAdapter.withdrawPrincipalToPortfolio(weth.address);
        expect(await aaveAdapter.isTokenSupported(weth.address)).to.be.true;
        await expect(aaveAdapter.setSupportedToken(weth.address, false))
            .to.emit(aaveAdapter, "MarketUpdated")
            .withArgs(weth.address, ethers.constants.AddressZero);
        expect(await aaveAdapter.isTokenSupported(weth.address)).to.be.false;

        const aWethAddr = (await mockAavePool.getReserveData(weth.address)).aTokenAddress;
        await expect(aaveAdapter.setSupportedToken(weth.address, true))
            .to.emit(aaveAdapter, "MarketUpdated")
            .withArgs(weth.address, aWethAddr);
        debugLog("2.2 Unwound, disabled, and re-enabled WETH reserve -> aWETH:", aWethAddr);

        await ethers.provider.send("hardhat_impersonateAccount", [portfolioArb.address]);
        const portfolioSigner = await ethers.getSigner(portfolioArb.address);
        await f.setHardhatBalance(portfolioSigner, Utils.toWei("10"));

        await expect(aaveAdapter.connect(portfolioSigner).onWithdraw(weth.address, 0))
            .to.be.revertedWithCustomError(aaveAdapter, "ZeroAmount");
        await expect(aaveAdapter.connect(portfolioSigner).onWithdraw(weth.address, Utils.toWei("1")))
            .to.be.revertedWithCustomError(aaveAdapter, "InsufficientPrincipal");

        await ethers.provider.send("hardhat_stopImpersonatingAccount", [portfolioArb.address]);
        debugLog("2.3 Zero & insufficient withdrawal guards verified");
    });

    it("Should keep deposits idle until keeper rebalance and pay shortfalls cleanly across target-bps changes", async () => {
        debugLog("\n=== [Aave Test 3] Keeper-Driven Vault Buffer Deposit, Rebalance & Shortfall Withdrawal ===");
        const { arbitrumChain } = f.getChains();

        await auditStep("3.1a Deposit 100 ETH -> idle WETH", wethCtx(), async () =>
            f.depositNative(portfolioArb, trader1, "100")
        );
        await auditStep("3.1b Keeper rebalanceYield(WETH) at 8000 bps", wethCtx(), async () =>
            aaveAdapter.rebalanceYield(WETH)
        );
        expect(await aaveAdapter.principalStaked(weth.address)).to.equal(Utils.toWei("80"));
        expect(await weth.balanceOf(portfolioArb.address)).to.equal(Utils.toWei("20"));

        await portfolioArb.setYieldStakeBps(WETH, 9000);
        await auditStep("3.2a Deposit 50 ETH (stays idle before rebalance)", wethCtx(), async () =>
            f.depositNative(portfolioArb, trader1, "50")
        );
        expect(await aaveAdapter.principalStaked(weth.address)).to.equal(Utils.toWei("80"));
        expect(await weth.balanceOf(portfolioArb.address)).to.equal(Utils.toWei("70"));

        await auditStep("3.2b Keeper rebalanceYield(WETH) at 9000 bps", wethCtx(), async () =>
            aaveAdapter.rebalanceYield(WETH)
        );
        expect(await aaveAdapter.principalStaked(weth.address)).to.equal(Utils.toWei("135"));
        expect(await weth.balanceOf(portfolioArb.address)).to.equal(Utils.toWei("15"));

        // Withdraw 50 ETH (idle=15 -> shortfall=35 redeemed from Aave -> staked=100, idle=0)
        await portfolioArb.setYieldStakeBps(WETH, 2000);
        await auditStep("3.3a Shortfall withdraw 50 ETH", wethCtx(), async () =>
            f.withdrawTokenToDst(portfolioSub, trader1, ETH, 18, "50", arbitrumChain.chainListOrgId)
        );
        expect(await aaveAdapter.principalStaked(weth.address)).to.equal(Utils.toWei("100"));
        expect(await weth.balanceOf(portfolioArb.address)).to.equal(0);

        // Keeper rebalance restores 20% target (20 staked, 80 idle)
        await auditStep("3.3b Keeper rebalanceYield(WETH) unwind to 2000 bps", wethCtx(), async () =>
            aaveAdapter.rebalanceYield(WETH)
        );
        expect(await aaveAdapter.principalStaked(weth.address)).to.equal(Utils.toWei("20"));
        expect(await weth.balanceOf(portfolioArb.address)).to.equal(Utils.toWei("80"));
    });

    it("Should handle native ETH deposit -> WETH staking, rebasing aWETH yield harvest to bridgeFeeCollected, rebalance, and conditional unwrap", async () => {
        debugLog("\n=== [Aave Test 4] WETH Staking, Yield Harvest, Rebalance & Conditional Unwrap ===");
        const { arbitrumChain } = f.getChains();

        await auditStep("4.0a Deposit 100 ETH -> idle WETH", wethCtx(), async () =>
            f.depositNative(portfolioArb, trader1, "100")
        );
        await auditStep("4.0b Keeper rebalanceYield(WETH) at 8000 bps", wethCtx(), async () =>
            aaveAdapter.rebalanceYield(WETH)
        );
        expect(await weth.balanceOf(portfolioArb.address)).to.equal(Utils.toWei("20"));
        expect(await ethers.provider.getBalance(portfolioArb.address)).to.equal(0);
        expect(await aaveAdapter.principalStaked(weth.address)).to.equal(Utils.toWei("80"));
        expect(await aaveAdapter.getTotalUnderlying(weth.address)).to.equal(Utils.toWei("80"));
        expect(await aaveAdapter.getAvailableLiquidity(weth.address)).to.equal(Utils.toWei("80"));

        await expect(aaveAdapter.harvestYield(WETH))
            .to.be.revertedWithCustomError(aaveAdapter, "NoYieldAvailable");

        await weth.deposit({ value: Utils.toWei("3") });
        await weth.transfer(aWeth.address, Utils.toWei("3"));
        await accrueAaveYield(aWeth, aaveAdapter.address, Utils.toWei("3"));

        expect(await aaveAdapter.getTotalUnderlying(weth.address)).to.equal(Utils.toWei("83"));
        expect(await aaveAdapter.callStatic.getAccruedYieldBySymbol(WETH)).to.equal(Utils.toWei("3"));

        const expectedHarvest = Utils.toWei("3").sub(1);
        await auditStep("4.1 Harvest 3 WETH rebasing yield -> bridgeFeeCollected", wethCtx(), async () => {
            const tx = await aaveAdapter.harvestYield(WETH);
            await expect(tx)
                .to.emit(aaveAdapter, "YieldHarvested")
                .withArgs(WETH, weth.address, expectedHarvest, expectedHarvest);
            return tx;
        });

        expect(await aaveAdapter.principalStaked(weth.address)).to.equal(Utils.toWei("80"));
        expect(await aaveAdapter.totalYieldWithdrawn(weth.address)).to.equal(expectedHarvest);
        expect(await portfolioArb.bridgeFeeCollected(WETH)).to.equal(expectedHarvest);
        expect(await weth.balanceOf(portfolioArb.address)).to.equal(Utils.toWei("20").add(expectedHarvest));

        await portfolioArb.setYieldStakeBps(WETH, 9000);
        await auditStep("4.2 Rebalance WETH upward to 90% (reservedFees untouched)", wethCtx(), async () =>
            aaveAdapter.rebalanceYield(WETH)
        );
        expect(await aaveAdapter.principalStaked(weth.address)).to.equal(Utils.toWei("90"));
        expect(await weth.balanceOf(portfolioArb.address)).to.equal(Utils.toWei("10").add(expectedHarvest));

        await portfolioArb.setYieldStakeBps(WETH, 5000);
        await auditStep("4.3 Rebalance WETH downward to 50%", wethCtx(), async () =>
            aaveAdapter.rebalanceYield(WETH)
        );
        expect(await aaveAdapter.principalStaked(weth.address)).to.equal(Utils.toWei("50"));
        expect(await weth.balanceOf(portfolioArb.address)).to.equal(Utils.toWei("50").add(expectedHarvest));

        await portfolioArb.setYieldStakeBps(WETH, 0);
        await auditStep("4.4 Rebalance WETH unwind to 0%", wethCtx(), async () =>
            aaveAdapter.rebalanceYield(WETH)
        );
        expect(await aaveAdapter.principalStaked(weth.address)).to.equal(0);
        expect(await weth.balanceOf(portfolioArb.address)).to.equal(Utils.toWei("100").add(expectedHarvest));

        const wethBalBefore = await weth.balanceOf(trader1.address);
        await auditStep("4.5a Withdraw 50 ETH as ERC-20 WETH", wethCtx(), async () =>
            f.withdrawTokenToDst(portfolioSub, trader1, ETH, 18, "50", arbitrumChain.chainListOrgId)
        );
        expect((await weth.balanceOf(trader1.address)).sub(wethBalBefore)).to.equal(Utils.toWei("50"));

        const ethBalBefore = await ethers.provider.getBalance(trader1.address);
        const unwrapTx = await auditStep("4.5b Withdraw 30 ETH with Options.UNWRAP (0x02)", wethCtx(), async () =>
            f.withdrawTokenToDst(
                portfolioSub,
                trader1,
                ETH,
                18,
                "30",
                arbitrumChain.chainListOrgId,
                0,
                "0x02"
            )
        );
        const unwrapReceipt = await unwrapTx.wait();
        const unwrapGas = unwrapReceipt.gasUsed.mul(unwrapReceipt.effectiveGasPrice);
        const nativeReceived = (await ethers.provider.getBalance(trader1.address)).add(unwrapGas).sub(ethBalBefore);
        expect(nativeReceived).to.equal(Utils.toWei("30"));

        await auditStep("4.6 Collect harvested WETH bridge fees", wethCtx(), async () =>
            portfolioArb.collectBridgeFees([WETH])
        );
        expect(await portfolioArb.bridgeFeeCollected(WETH)).to.equal(0);
        expect(await weth.balanceOf(portfolioArb.address)).to.equal(Utils.toWei("20"));
    });

    it("Should handle ERC20 Aave V3 lifecycle, rebasing aToken yield harvest to bridgeFeeCollected, rebalance, and withdrawal", async () => {
        debugLog("\n=== [Aave Test 5] ERC-20 (6-dec USDT) Aave V3 Lifecycle ===");
        const { arbitrumChain } = f.getChains();

        await USDTArb.mint(trader1.address, Utils.parseUnits("100", token_decimals));
        await auditStep("5.1a Deposit 100 USDT (6d)", usdtCtx(), async () =>
            f.depositToken(portfolioArb, trader1, USDTArb, token_decimals, USDT, "100")
        );
        await auditStep("5.1b Keeper rebalanceYield(USDT) at 8000 bps", usdtCtx(), async () =>
            aaveAdapter.rebalanceYield(USDT)
        );

        expect(await USDTArb.balanceOf(portfolioArb.address)).to.equal(Utils.parseUnits("20", token_decimals));
        expect(await aaveAdapter.principalStaked(USDTArb.address)).to.equal(Utils.parseUnits("80", token_decimals));
        expect(await aaveAdapter.getTotalUnderlying(USDTArb.address)).to.equal(Utils.parseUnits("80", token_decimals));
        expect(await USDTArb.allowance(aaveAdapter.address, mockAavePool.address)).to.equal(0);

        const yieldAccrued = Utils.parseUnits("6.5", token_decimals);
        const expectedHarvest = yieldAccrued.sub(1);
        await USDTArb.mint(aUsdt.address, yieldAccrued);
        await accrueAaveYield(aUsdt, aaveAdapter.address, yieldAccrued);

        await auditStep("5.2 Harvest 6.5 USDT (6d) yield -> bridgeFeeCollected", usdtCtx(), async () =>
            aaveAdapter.harvestYield(USDT)
        );

        expect(await aaveAdapter.principalStaked(USDTArb.address)).to.equal(Utils.parseUnits("80", token_decimals));
        expect(await aaveAdapter.totalYieldWithdrawn(USDTArb.address)).to.equal(expectedHarvest);
        expect(await portfolioArb.bridgeFeeCollected(USDT)).to.equal(expectedHarvest);

        await portfolioArb.setYieldStakeBps(USDT, 5000);
        await auditStep("5.3 Rebalance USDT (6d) to 50%", usdtCtx(), async () =>
            aaveAdapter.rebalanceYield(USDT)
        );
        expect(await aaveAdapter.principalStaked(USDTArb.address)).to.equal(Utils.parseUnits("50", token_decimals));
        expect(await USDTArb.balanceOf(portfolioArb.address)).to.equal(Utils.parseUnits("50", token_decimals).add(expectedHarvest));

        await auditStep("5.4 Full 100 USDT (6d) user withdrawal", usdtCtx(), async () =>
            f.withdrawTokenToDst(portfolioSub, trader1, USDT, token_decimals, "100", arbitrumChain.chainListOrgId)
        );
        expect(await aaveAdapter.principalStaked(USDTArb.address)).to.equal(0);
        expect(await USDTArb.balanceOf(portfolioArb.address)).to.equal(expectedHarvest);

        await auditStep("5.5 Collect harvested USDT (6d) bridge fees", usdtCtx(), async () =>
            portfolioArb.collectBridgeFees([USDT])
        );
        expect(await portfolioArb.bridgeFeeCollected(USDT)).to.equal(0);
        expect(await USDTArb.balanceOf(portfolioArb.address)).to.equal(0);
    });

    it("Should clamp rounding drift within maxRoundingDust, protect principal on tiny harvests, and handle Aave withdraw rounding fallback", async () => {
        debugLog("\n=== [Aave Test 6] Drift Clamp, Tiny Harvest Guard & Withdraw Fallback ===");
        await f.depositNative(portfolioArb, trader1, "100");
        await aaveAdapter.rebalanceYield(WETH);
        expect(await aaveAdapter.principalStaked(weth.address)).to.equal(Utils.toWei("80"));

        await ethers.provider.send("hardhat_impersonateAccount", [portfolioArb.address]);
        const portfolioSigner = await ethers.getSigner(portfolioArb.address);
        await f.setHardhatBalance(portfolioSigner, Utils.toWei("1"));

        // 1. Burn 1 wei of aWeth from aaveAdapter to simulate Aave rayMul/rayDiv 1-wei rounding deficit
        await ethers.provider.send("hardhat_impersonateAccount", [aaveAdapter.address]);
        const adapterSigner = await ethers.getSigner(aaveAdapter.address);
        await f.setHardhatBalance(adapterSigner, Utils.toWei("1"));
        await aWeth.connect(adapterSigner).transfer(owner.address, 1);
        await ethers.provider.send("hardhat_stopImpersonatingAccount", [aaveAdapter.address]);

        const expectedWithdrawn = Utils.toWei("80").sub(1);
        await expect(aaveAdapter.connect(portfolioSigner).onWithdraw(weth.address, Utils.toWei("80")))
            .to.emit(aaveAdapter, "Withdrawn")
            .withArgs(weth.address, expectedWithdrawn);
        debugLog("6.1 Full 80 WETH withdraw w/ 1-wei deficit -> redeemed:", fmt(expectedWithdrawn), "| principal:", fmt(await aaveAdapter.principalStaked(weth.address)));
        expect(await aaveAdapter.principalStaked(weth.address)).to.equal(0);

        // 2. Re-stake via rebalanceYield, burn 2 wei, and do a partial withdrawal -> clamps principalStaked down by 2 wei
        await aaveAdapter.rebalanceYield(WETH);
        const restaked = await aaveAdapter.principalStaked(weth.address);
        debugLog("6.2a Re-staked via rebalanceYield -> principal:", fmt(restaked));

        await ethers.provider.send("hardhat_impersonateAccount", [aaveAdapter.address]);
        await aWeth.connect(adapterSigner).transfer(owner.address, 2);
        await ethers.provider.send("hardhat_stopImpersonatingAccount", [aaveAdapter.address]);

        await aaveAdapter.connect(portfolioSigner).onWithdraw(weth.address, Utils.toWei("40"));
        debugLog(
            "6.2b After 2-wei drift partial withdraw -> principal clamped to:",
            fmt(await aaveAdapter.principalStaked(weth.address)),
            "| remaining aWeth:",
            fmt(await aWeth.balanceOf(aaveAdapter.address))
        );
        expect(await aaveAdapter.principalStaked(weth.address)).to.equal(restaked.sub(Utils.toWei("40")).sub(2));

        // 3. Accrue 10 wei of yield and harvest (leaves 1 wei cushion -> totalUnderlying == principalStaked + 1)
        await weth.deposit({ value: 10 });
        await weth.transfer(aWeth.address, 10);
        await accrueAaveYield(aWeth, aaveAdapter.address, 10);
        await aaveAdapter.harvestYield(WETH);
        debugLog(
            "6.3 After harvesting 10 wei yield (leaving 1-wei cushion) -> principal:",
            fmt(await aaveAdapter.principalStaked(weth.address)),
            "| aWeth:",
            fmt(await aWeth.balanceOf(aaveAdapter.address))
        );

        // 4. Simulate Aave ceil scaled-burn eating 2 extra wei on tiny harvest
        await weth.deposit({ value: 1 });
        await weth.transfer(aWeth.address, 1);
        await accrueAaveYield(aWeth, aaveAdapter.address, 1);
        await mockAavePool.setBurnExtraOnWithdraw(weth.address, 2);

        const principalBeforeHarvest = await aaveAdapter.principalStaked(weth.address);
        debugLog("6.4 Tiny harvest w/ burnExtra=2 wei -> expect NoYieldAvailable");
        await expect(aaveAdapter.harvestYield(WETH))
            .to.be.revertedWithCustomError(aaveAdapter, "NoYieldAvailable");
        expect(await aaveAdapter.principalStaked(weth.address)).to.equal(principalBeforeHarvest);

        // 5a. False arm of `getAvailableLiquidity(_token) >= available` inside catch:
        //     When pool cash < available while burnExtra=1 and available <= principal + 1, re-reverts without retrying type(uint256).max
        await mockAavePool.setBurnExtraOnWithdraw(weth.address, 1);
        const availBeforeUnwind = await aWeth.balanceOf(aaveAdapter.address);
        const poolCashBefore = await weth.balanceOf(aWeth.address);
        const drainAmt = poolCashBefore.sub(Utils.toWei("1"));
        await ethers.provider.send("hardhat_impersonateAccount", [aWeth.address]);
        const aWethSigner = await ethers.getSigner(aWeth.address);
        await f.setHardhatBalance(aWethSigner, Utils.toWei("1"));
        await weth.connect(aWethSigner).transfer(owner.address, drainAmt);
        await f.setHardhatBalance(aWethSigner, BigNumber.from(0));
        await ethers.provider.send("hardhat_stopImpersonatingAccount", [aWeth.address]);

        await expect(
            aaveAdapter.connect(portfolioSigner).onWithdraw(weth.address, availBeforeUnwind)
        ).to.be.reverted;

        // Restore pool cash for step 5b
        await weth.connect(owner).transfer(aWeth.address, drainAmt);

        // 5b. Full principal withdrawal when Aave ceil scaled-burn exceeds available by 1 wei (burnExtra = 1)
        await aaveAdapter.withdrawPrincipalToPortfolio(weth.address);
        debugLog(
            "6.5 After burnExtra=1 unwind -> principal:",
            fmt(await aaveAdapter.principalStaked(weth.address)),
            "| residualAToken:",
            (await aWeth.balanceOf(aaveAdapter.address)).toString(),
            "wei"
        );
        expect(await aaveAdapter.principalStaked(weth.address)).to.equal(0);
        expect(await aWeth.balanceOf(aaveAdapter.address)).to.equal(1);
        expect(availBeforeUnwind).to.be.gt(0);

        await mockAavePool.setBurnExtraOnWithdraw(weth.address, 0);
        await ethers.provider.send("hardhat_stopImpersonatingAccount", [portfolioArb.address]);
    });

    it("Should pay <=idle withdrawals from idle, pull exact shortfall on partial illiquidity, and revert when shortfall exceeds pool cash", async () => {
        markSyntheticDriftTest(); // Direct processXFerPayload bypasses Subnet/InventoryManager burn
        debugLog("\n=== [Aave Test 7] FIFO Idle-First Fast-Path & Exact Shortfall Redemption Under Partial Illiquidity ===");
        const { arbitrumChain } = f.getChains();

        await f.depositNative(portfolioArb, trader1, "100");
        await aaveAdapter.rebalanceYield(WETH);
        expect(await aaveAdapter.principalStaked(weth.address)).to.equal(Utils.toWei("80"));

        // Healthy market: withdrawals <= idle (1.5 ETH <= 20 idle) pay straight from idle even when bps=0
        await portfolioArb.setYieldStakeBps(WETH, 0);
        await f.withdrawTokenToDst(portfolioSub, trader1, ETH, 18, "1.5", arbitrumChain.chainListOrgId);
        debugLog("7.1 Healthy idle withdraw (1.5 ETH <= 20 idle) -> staked unchanged:", fmt(await aaveAdapter.principalStaked(weth.address)));
        expect(await aaveAdapter.principalStaked(weth.address)).to.equal(Utils.toWei("80"));
        expect(await weth.balanceOf(portfolioArb.address)).to.equal(Utils.toWei("18.5"));

        // Keeper rebalance at 0 bps unwinds staked principal to 0; subsequent 0.5 ETH withdraw uses idle
        await aaveAdapter.rebalanceYield(WETH);
        expect(await aaveAdapter.principalStaked(weth.address)).to.equal(0);
        await f.withdrawTokenToDst(portfolioSub, trader1, ETH, 18, "0.5", arbitrumChain.chainListOrgId);
        expect(await weth.balanceOf(portfolioArb.address)).to.equal(Utils.toWei("98"));

        // Re-stake at 8000 bps (78.4 staked, 19.6 idle)
        await portfolioArb.setYieldStakeBps(WETH, 8000);
        await aaveAdapter.rebalanceYield(WETH);
        const stakedBefore = await aaveAdapter.principalStaked(weth.address);
        const idleBefore = await weth.balanceOf(portfolioArb.address);
        debugLog("7.2 Re-staked at 80% -> staked:", fmt(stakedBefore), "| idle:", fmt(idleBefore));

        const withdrawQty = Utils.toWei("39.5");
        const shortfall = withdrawQty.sub(idleBefore); // 39.5 - 19.6 = 19.9 WETH

        // Drain pool cash to shortfall + 1 WETH (20.9 WETH)
        const poolCash = await weth.balanceOf(aWeth.address);
        const targetCash = shortfall.add(Utils.toWei("1"));
        expect(poolCash).to.be.gt(targetCash);
        const drainAmount = poolCash.sub(targetCash);
        await ethers.provider.send("hardhat_impersonateAccount", [aWeth.address]);
        const aTokenSigner = await ethers.getSigner(aWeth.address);
        await f.setHardhatBalance(aTokenSigner, Utils.toWei("1"));
        await weth.connect(aTokenSigner).transfer(owner.address, drainAmount);
        await ethers.provider.send("hardhat_stopImpersonatingAccount", [aWeth.address]);

        await portfolioArb.grantRole(await portfolioArb.PORTFOLIO_BRIDGE_ROLE(), owner.address);
        const withdrawXfer = {
            nonce: 0,
            transaction: 0, // Tx.WITHDRAW
            trader: Utils.addressToBytes32(trader1.address),
            symbol: WETH,
            quantity: withdrawQty,
            timestamp: BigNumber.from(await f.latestTime()),
            customdata: Utils.emptyCustomData(),
        };

        // FIFO idle-first consumes all 19.6 WETH idle + pulls exact 19.9 WETH shortfall from Aave (leaving 1.0 WETH pool cash)
        const traderWethBefore = await weth.balanceOf(trader1.address);
        await portfolioArb.processXFerPayload(withdrawXfer);

        debugLog(
            "7.3 After FIFO shortfall withdraw (19.6 idle + 19.9 pool shortfall) -> staked:",
            fmt(await aaveAdapter.principalStaked(weth.address)),
            "| idle:",
            fmt(await weth.balanceOf(portfolioArb.address))
        );
        expect((await weth.balanceOf(trader1.address)).sub(traderWethBefore)).to.equal(withdrawQty);
        expect(await aaveAdapter.principalStaked(weth.address)).to.equal(stakedBefore.sub(shortfall));
        expect(await weth.balanceOf(portfolioArb.address)).to.equal(0);

        // Attempting to withdraw 2 WETH when idle == 0 and remaining pool cash == 1 WETH reverts cleanly for bridge retry
        await expect(
            portfolioArb.processXFerPayload({
                ...withdrawXfer,
                nonce: 1,
                quantity: Utils.toWei("2"),
            })
        ).to.be.reverted;
    });

    it("Should claim all rewards via claimAndSweepRewards, selectively claim via claimReward, sweep unsolicited tokens, and block detached adapter calls", async () => {
        debugLog("\n=== [Aave Test 8] Rewards Claiming, sweepToken & Detached Adapter ===");
        const rewardToken = await f.deployMockToken("ARB", 18);
        const airdropToken = await f.deployMockToken("DROP", 18);

        await expect(
            aaveAdapter.claimAndSweepRewards(owner.address)
        ).to.be.revertedWithCustomError(aaveAdapter, "ZeroAddress");
        await expect(
            aaveAdapter.claimReward([aWeth.address], rewardToken.address, Utils.toWei("1"), owner.address)
        ).to.be.revertedWithCustomError(aaveAdapter, "ZeroAddress");

        const MockRewardsFactory = await ethers.getContractFactory("MockAaveRewardsController");
        const mockRewards = await MockRewardsFactory.deploy();
        await aaveAdapter.setRewardsController(mockRewards.address);

        await expect(aaveAdapter.connect(trader1).claimAndSweepRewards(owner.address)).to.be.reverted;
        await expect(aaveAdapter.claimAndSweepRewards(ethers.constants.AddressZero))
            .to.be.revertedWithCustomError(aaveAdapter, "ZeroAddress");

        await expect(
            aaveAdapter.connect(trader1).claimReward([aWeth.address], rewardToken.address, Utils.toWei("1"), owner.address)
        ).to.be.reverted;
        await expect(
            aaveAdapter.claimReward([aWeth.address], rewardToken.address, Utils.toWei("1"), ethers.constants.AddressZero)
        ).to.be.revertedWithCustomError(aaveAdapter, "ZeroAddress");
        await expect(
            aaveAdapter.claimReward([aWeth.address], ethers.constants.AddressZero, Utils.toWei("1"), owner.address)
        ).to.be.revertedWithCustomError(aaveAdapter, "ZeroAddress");

        await aaveAdapter.claimReward([], rewardToken.address, Utils.toWei("1"), owner.address);

        await rewardToken.mint(mockRewards.address, Utils.toWei("40"));
        await mockRewards.setRewardBalance(aaveAdapter.address, rewardToken.address, Utils.toWei("15"));

        await expect(aaveAdapter.claimAndSweepRewards(owner.address))
            .to.emit(aaveAdapter, "RewardsClaimedAndSwept")
            .withArgs(rewardToken.address, owner.address, Utils.toWei("15"));
        expect(await rewardToken.balanceOf(owner.address)).to.equal(Utils.toWei("15"));

        await mockRewards.setRewardBalance(aaveAdapter.address, rewardToken.address, Utils.toWei("25"));
        await expect(
            aaveAdapter.claimReward([aWeth.address], rewardToken.address, ethers.constants.MaxUint256, owner.address)
        )
            .to.emit(aaveAdapter, "RewardsClaimedAndSwept")
            .withArgs(rewardToken.address, owner.address, Utils.toWei("25"));
        expect(await rewardToken.balanceOf(owner.address)).to.equal(Utils.toWei("40"));
        debugLog("8.1 Total ARB claimed & swept:", fmt(await rewardToken.balanceOf(owner.address)));

        await expect(aaveAdapter.connect(trader1).sweepToken(airdropToken.address, owner.address)).to.be.reverted;
        await expect(aaveAdapter.sweepToken(ethers.constants.AddressZero, owner.address))
            .to.be.revertedWithCustomError(aaveAdapter, "ZeroAddress");
        await expect(aaveAdapter.sweepToken(airdropToken.address, ethers.constants.AddressZero))
            .to.be.revertedWithCustomError(aaveAdapter, "ZeroAddress");
        await expect(aaveAdapter.sweepToken(aWeth.address, owner.address))
            .to.be.revertedWithCustomError(aaveAdapter, "InvalidMarketConfiguration");

        await airdropToken.mint(aaveAdapter.address, Utils.toWei("7"));
        await expect(aaveAdapter.sweepToken(airdropToken.address, owner.address))
            .to.emit(aaveAdapter, "RewardsClaimedAndSwept")
            .withArgs(airdropToken.address, owner.address, Utils.toWei("7"));
        expect(await airdropToken.balanceOf(owner.address)).to.equal(Utils.toWei("7"));

        await f.depositNative(portfolioArb, trader1, "100");
        await aaveAdapter.rebalanceYield(WETH);
        expect(await aaveAdapter.principalStaked(weth.address)).to.equal(Utils.toWei("80"));
        expect(await aaveAdapter.hasStakedPrincipal()).to.be.true;
        await expect(portfolioArb.setYieldAdapter(ethers.constants.AddressZero))
            .to.be.revertedWithCustomError(portfolioArb, "NonZeroBalance");

        await weth.deposit({ value: Utils.toWei("1") });
        await weth.transfer(aWeth.address, Utils.toWei("1"));
        await accrueAaveYield(aWeth, aaveAdapter.address, Utils.toWei("1"));

        await aaveAdapter.withdrawPrincipalToPortfolio(weth.address);
        expect(await aaveAdapter.principalStaked(weth.address)).to.equal(0);
        expect(await weth.balanceOf(portfolioArb.address)).to.equal(Utils.toWei("100"));
        expect(await aaveAdapter.hasStakedPrincipal()).to.be.false;

        await aaveAdapter.harvestYield(WETH);
        await aaveAdapter.withdrawPrincipalToPortfolio(weth.address);

        await portfolioArb.setYieldAdapter(ethers.constants.AddressZero);
        await expect(aaveAdapter.rebalanceYield(WETH))
            .to.be.revertedWithCustomError(aaveAdapter, "AdapterNotActive");
        await expect(aaveAdapter.harvestYield(WETH))
            .to.be.revertedWithCustomError(aaveAdapter, "AdapterNotActive");
        debugLog("8.2 Unwind, harvest, and detached adapter guards verified");
    });

    it("Should cover remaining AaveAdapter branches (replacement/removal of supportedATokens, empty supportedATokens, residual allowance, and non-portfolioMain withdraw revert)", async () => {
        debugLog("\n=== [Aave Test 9] supportedATokens Replacement, Residual Allowance & Non-PM Revert ===");
        const AaveAdapterFactory = await ethers.getContractFactory("AaveAdapter");
        const standaloneAdapter = (await upgrades.deployProxy(
            AaveAdapterFactory,
            [portfolioArb.address, await aaveAdapter.addressesProvider()],
            { kind: "transparent" }
        )) as AaveAdapter;

        const MockRewardsFactory = await ethers.getContractFactory("MockAaveRewardsController");
        const mockRewards = await MockRewardsFactory.deploy();
        await standaloneAdapter.setRewardsController(mockRewards.address);
        await standaloneAdapter.claimAndSweepRewards(owner.address);

        const token0 = await f.deployMockToken("TKN0", 18);
        await mockAavePool.initReserve(token0.address, "Aave TKN0", "aTKN0", 18);
        await standaloneAdapter.setSupportedToken(token0.address, true);

        const tokenA = await f.deployMockToken("TKNA", 18);
        const TKNA = Utils.fromUtf8("TKNA");
        await f.addToken(portfolioArb, portfolioSub, tokenA, 0.5);

        await mockAavePool.initReserve(tokenA.address, "Aave TKNA 1", "aTKNA1", 18);
        const aTokenA1Addr = (await mockAavePool.getReserveData(tokenA.address)).aTokenAddress;
        await standaloneAdapter.setSupportedToken(tokenA.address, true);
        expect(await standaloneAdapter.isAToken(aTokenA1Addr)).to.be.true;

        await mockAavePool.initReserve(tokenA.address, "Aave TKNA 2", "aTKNA2", 18);
        const aTokenA2Addr = (await mockAavePool.getReserveData(tokenA.address)).aTokenAddress;
        await expect(standaloneAdapter.setSupportedToken(tokenA.address, true))
            .to.emit(standaloneAdapter, "MarketUpdated")
            .withArgs(tokenA.address, aTokenA2Addr);
        expect(await standaloneAdapter.isAToken(aTokenA1Addr)).to.be.false;
        expect(await standaloneAdapter.isAToken(aTokenA2Addr)).to.be.true;
        debugLog("9.1 Replaced aTKNA1 with aTKNA2:", aTokenA2Addr);

        await ethers.provider.send("hardhat_impersonateAccount", [standaloneAdapter.address]);
        const standaloneSigner = await ethers.getSigner(standaloneAdapter.address);
        await f.setHardhatBalance(standaloneSigner, Utils.toWei("1"));
        await tokenA.connect(standaloneSigner).approve(mockAavePool.address, 5);
        await ethers.provider.send("hardhat_stopImpersonatingAccount", [standaloneAdapter.address]);

        await portfolioArb.setYieldAdapter(standaloneAdapter.address);
        await portfolioArb.setYieldStakeBps(TKNA, 10000);
        await tokenA.mint(portfolioArb.address, Utils.toWei("10"));
        await standaloneAdapter.rebalanceYield(TKNA);
        debugLog("9.2 Staked 10 TKNA w/ residual allowance -> staked:", fmt(await standaloneAdapter.principalStaked(tokenA.address)));
        expect(await standaloneAdapter.principalStaked(tokenA.address)).to.equal(Utils.toWei("10"));

        const aTokenA2 = await ethers.getContractAt("MockToken", aTokenA2Addr);
        await accrueAaveYield(aTokenA2, standaloneAdapter.address, Utils.toWei("2"));
        await tokenA.mint(aTokenA2Addr, Utils.toWei("2"));
        await mockAavePool.setBurnExtraOnWithdraw(tokenA.address, 5);

        await expect(standaloneAdapter.harvestYield(TKNA)).to.be.reverted;

        await mockAavePool.setBurnExtraOnWithdraw(tokenA.address, 0);
        await standaloneAdapter.withdrawPrincipalToPortfolio(tokenA.address);
        await standaloneAdapter.harvestYield(TKNA);
        await portfolioArb.setYieldStakeBps(TKNA, 0);
        await portfolioArb.setYieldAdapter(aaveAdapter.address);
        debugLog("9.3 Residual allowance & non-PM harvest revert verified");
    });

    it("Should cover remaining AaveAdapter setSupportedToken and _withdraw edge branches", async () => {
        markSyntheticDriftTest(); // Zeroes aUsdt storage slot directly via hardhat_setStorageAt
        debugLog("\n=== [Aave Test 10] setSupportedToken & _withdraw Edge Branches ===");
        const unconfiguredToken = await f.deployMockToken("UNCFG", 18);
        const UNCFG = Utils.fromUtf8("UNCFG");
        await f.addToken(portfolioArb, portfolioSub, unconfiguredToken, 0.5);

        await expect(aaveAdapter.rebalanceYield(UNCFG))
            .to.be.revertedWithCustomError(aaveAdapter, "TokenNotSupported");

        await ethers.provider.send("hardhat_impersonateAccount", [portfolioArb.address]);
        const pmSigner = await ethers.getSigner(portfolioArb.address);
        await f.setHardhatBalance(pmSigner, Utils.toWei("1"));

        // Locate principalStaked slot dynamically across OZ v5 storage layout
        const probeHex = ethers.utils.hexZeroPad(Utils.toWei("123456789").toHexString(), 32);
        let principalSlot = -1;
        for (let slot = 0; slot <= 320; slot++) {
            const candidate = ethers.utils.solidityKeccak256(["uint256", "uint256"], [unconfiguredToken.address, slot]);
            const orig = await ethers.provider.getStorageAt(aaveAdapter.address, candidate);
            await ethers.provider.send("hardhat_setStorageAt", [aaveAdapter.address, candidate, probeHex]);
            if ((await aaveAdapter.principalStaked(unconfiguredToken.address)).eq(Utils.toWei("123456789"))) {
                principalSlot = slot;
                await ethers.provider.send("hardhat_setStorageAt", [aaveAdapter.address, candidate, orig]);
                break;
            }
            await ethers.provider.send("hardhat_setStorageAt", [aaveAdapter.address, candidate, orig]);
        }
        expect(principalSlot).to.be.gte(0);

        const uncfgPrincipalKey = ethers.utils.solidityKeccak256(
            ["uint256", "uint256"],
            [unconfiguredToken.address, principalSlot]
        );
        await ethers.provider.send("hardhat_setStorageAt", [
            aaveAdapter.address,
            uncfgPrincipalKey,
            ethers.utils.hexZeroPad(Utils.toWei("1").toHexString(), 32),
        ]);
        await expect(aaveAdapter.connect(pmSigner).onWithdraw(unconfiguredToken.address, Utils.toWei("1")))
            .to.be.revertedWithCustomError(aaveAdapter, "TokenNotSupported");
        await ethers.provider.send("hardhat_setStorageAt", [
            aaveAdapter.address,
            uncfgPrincipalKey,
            ethers.constants.HashZero,
        ]);

        await USDTArb.mint(trader1.address, Utils.parseUnits("100", token_decimals));
        await f.depositToken(portfolioArb, trader1, USDTArb, token_decimals, USDT, "100");
        await aaveAdapter.rebalanceYield(USDT);
        expect(await aaveAdapter.principalStaked(USDTArb.address)).to.equal(Utils.parseUnits("80", token_decimals));

        await mockAavePool.initReserve(USDTArb.address, "Aave Arbitrum USDT v2", "aArbUSDT2", token_decimals);
        await expect(aaveAdapter.setSupportedToken(USDTArb.address, true))
            .to.be.revertedWithCustomError(aaveAdapter, "InvalidMarketConfiguration");

        const expectedHex = ethers.utils.hexZeroPad(Utils.parseUnits("80", token_decimals).toHexString(), 32);
        let slotKey = "";
        for (let slot = 0; slot <= 15; slot++) {
            const candidate = ethers.utils.solidityKeccak256(["uint256", "uint256"], [aaveAdapter.address, slot]);
            if ((await ethers.provider.getStorageAt(aUsdt.address, candidate)) === expectedHex) {
                slotKey = candidate;
                break;
            }
        }
        debugLog("10.1 Located aUsdt slotKey:", slotKey);
        expect(slotKey).to.not.equal("");

        await ethers.provider.send("hardhat_setStorageAt", [
            aUsdt.address,
            slotKey,
            ethers.constants.HashZero,
        ]);

        await expect(aaveAdapter.connect(pmSigner).onWithdraw(USDTArb.address, Utils.parseUnits("1", token_decimals)))
            .to.not.emit(aaveAdapter, "Withdrawn");
        debugLog("10.2 Zero aToken balance withdraw -> staked:", fmt(await aaveAdapter.principalStaked(USDTArb.address), token_decimals));
        expect(await aaveAdapter.principalStaked(USDTArb.address)).to.equal(0);

        await ethers.provider.send("hardhat_stopImpersonatingAccount", [portfolioArb.address]);
    });

    it("Should cover all remaining AaveAdapter else branches (idempotent enable, disable unconfigured, zero-claim rewards, non-admin setRewardsController, and yield-guarded withdraw revert)", async () => {
        debugLog("\n=== [Aave Test 11] Remaining AaveAdapter Else Branches ===");
        const unconfiguredToken = await f.deployMockToken("UNCFG2", 18);
        const rewardTokenZero = await f.deployMockToken("ZERO", 18);

        await expect(aaveAdapter.setSupportedToken(weth.address, true))
            .to.emit(aaveAdapter, "MarketUpdated")
            .withArgs(weth.address, aWeth.address);
        debugLog("11.1 Idempotent setSupportedToken(weth, true) -> aWeth:", aWeth.address);

        await expect(aaveAdapter.setSupportedToken(unconfiguredToken.address, false))
            .to.emit(aaveAdapter, "MarketUpdated")
            .withArgs(unconfiguredToken.address, ethers.constants.AddressZero);
        debugLog("11.2 Disabling unconfigured token emitted MarketUpdated(0)");

        await expect(aaveAdapter.connect(trader1).setRewardsController(owner.address)).to.be.reverted;

        const MockRewardsFactory = await ethers.getContractFactory("MockAaveRewardsController");
        const mockRewards = await MockRewardsFactory.deploy();
        await aaveAdapter.setRewardsController(mockRewards.address);

        await mockRewards.setRewardBalance(aaveAdapter.address, rewardTokenZero.address, 0);
        await expect(aaveAdapter.claimAndSweepRewards(owner.address))
            .to.not.emit(aaveAdapter, "RewardsClaimedAndSwept");
        debugLog("11.3 claimAndSweepRewards with 0 claimed amount skipped event");

        await expect(
            aaveAdapter.claimReward([aWeth.address], rewardTokenZero.address, ethers.constants.MaxUint256, owner.address)
        ).to.not.emit(aaveAdapter, "RewardsClaimedAndSwept");
        debugLog("11.4 claimReward with 0 accrued balance skipped event");

        await f.depositNative(portfolioArb, trader1, "100");
        await aaveAdapter.rebalanceYield(WETH);
        await weth.deposit({ value: Utils.toWei("2") });
        await weth.transfer(aWeth.address, Utils.toWei("2"));
        await accrueAaveYield(aWeth, aaveAdapter.address, Utils.toWei("2"));
        await mockAavePool.setBurnExtraOnWithdraw(weth.address, Utils.toWei("3"));

        await expect(aaveAdapter.withdrawPrincipalToPortfolio(weth.address)).to.be.reverted;
        debugLog("11.5 withdrawPrincipalToPortfolio bubbled revert when unharvested yield > 1 wei");

        await mockAavePool.setBurnExtraOnWithdraw(weth.address, 0);
    });

    it("Should verify BaseYieldAdapter ERC-20 accounting, reservedFees exclusion, drift clamping, reconcilePrincipal, and hasStakedPrincipal on AaveAdapter", async () => {
        debugLog("\n=== [Aave Test 12] BaseYieldAdapter ERC-20 Accounting, Drift Clamping & reconcilePrincipal ===");
        const { arbitrumChain } = f.getChains();

        expect(await aaveAdapter.callStatic.hasStakedPrincipal()).to.be.false;
        await expect(aaveAdapter.rebalanceYield(WETH))
            .to.emit(aaveAdapter, "Rebalanced")
            .withArgs(WETH, weth.address, 0);
        debugLog("12.1 Initial hasStakedPrincipal:", await aaveAdapter.callStatic.hasStakedPrincipal());

        await f.depositNative(portfolioArb, trader1, "100");
        await aaveAdapter.rebalanceYield(WETH);
        await weth.deposit({ value: Utils.toWei("5") });
        await weth.transfer(aWeth.address, Utils.toWei("5"));
        await accrueAaveYield(aWeth, aaveAdapter.address, Utils.toWei("5"));

        const expectedHarvest = Utils.toWei("5").sub(1);
        await aaveAdapter.harvestYield(WETH);
        expect(await portfolioArb.bridgeFeeCollected(WETH)).to.equal(expectedHarvest);
        debugLog(
            "12.2a After harvest -> principal:",
            fmt(await aaveAdapter.principalStaked(weth.address)),
            "| aWeth(adapter):",
            fmt(await aWeth.balanceOf(aaveAdapter.address))
        );

        await portfolioArb.setYieldStakeBps(WETH, 10000);
        await aaveAdapter.rebalanceYield(WETH);
        debugLog(
            "12.2b After 100% rebalance -> staked:",
            fmt(await aaveAdapter.principalStaked(weth.address)),
            "| pmWeth (reservedFees untouched):",
            fmt(await weth.balanceOf(portfolioArb.address))
        );
        expect(await aaveAdapter.principalStaked(weth.address)).to.equal(Utils.toWei("100"));
        expect(await weth.balanceOf(portfolioArb.address)).to.equal(expectedHarvest);

        await portfolioArb.setYieldStakeBps(WETH, 5000);
        await aaveAdapter.rebalanceYield(WETH);
        expect(await aaveAdapter.principalStaked(weth.address)).to.equal(Utils.toWei("50"));

        await portfolioArb.setYieldStakeBps(WETH, 9000);
        await portfolioArb.pause();
        await aaveAdapter.rebalanceYield(WETH);
        debugLog("12.3a Paused PM upward rebalance skipped -> staked:", fmt(await aaveAdapter.principalStaked(weth.address)));
        expect(await aaveAdapter.principalStaked(weth.address)).to.equal(Utils.toWei("50"));

        await portfolioArb.setYieldStakeBps(WETH, 2000);
        await aaveAdapter.rebalanceYield(WETH);
        debugLog("12.3b Paused PM downward rebalance unwound -> staked:", fmt(await aaveAdapter.principalStaked(weth.address)));
        expect(await aaveAdapter.principalStaked(weth.address)).to.equal(Utils.toWei("20"));
        await portfolioArb.unpause();

        // Simulate 2-wei Aave ray-math drift and trigger shortfall withdrawal (85 ETH > 80 idle -> 5 WETH shortfall)
        await ethers.provider.send("hardhat_impersonateAccount", [aaveAdapter.address]);
        const adapterSigner = await ethers.getSigner(aaveAdapter.address);
        await f.setHardhatBalance(adapterSigner, Utils.toWei("1"));
        await aWeth.connect(adapterSigner).transfer(owner.address, 3);
        await ethers.provider.send("hardhat_stopImpersonatingAccount", [aaveAdapter.address]);

        await f.withdrawTokenToDst(portfolioSub, trader1, ETH, 18, "85", arbitrumChain.chainListOrgId);
        const clampedPrincipal = await aaveAdapter.principalStaked(weth.address);
        const remainingAWeth = await aWeth.balanceOf(aaveAdapter.address);
        debugLog(
            "12.4 AFTER 85 ETH shortfall withdraw -> principal clamped to:",
            fmt(clampedPrincipal),
            "| aWeth(adapter):",
            fmt(remainingAWeth)
        );
        expect(clampedPrincipal).to.equal(remainingAWeth);
        expect(await aaveAdapter.callStatic.hasStakedPrincipal()).to.be.true;

        await aaveAdapter.withdrawPrincipalToPortfolio(weth.address);
        debugLog(
            "12.5 AFTER unwind -> principal:",
            fmt(await aaveAdapter.principalStaked(weth.address)),
            "| hasStakedPrincipal:",
            await aaveAdapter.callStatic.hasStakedPrincipal()
        );
        expect(await aaveAdapter.principalStaked(weth.address)).to.equal(0);
        expect(await aaveAdapter.callStatic.hasStakedPrincipal()).to.be.false;
    });
});
