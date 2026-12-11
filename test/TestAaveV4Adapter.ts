/**
 * Dexalot AaveV4Adapter (Aave V4 Spoke/Hub — Base) Test Suite
 *
 * Tests AaveV4Adapter ERC-20 (WETHB & USDC) staking, Hub/Spoke yield harvesting, multi-Spoke
 * reconfiguration, ReserveFlags bitmasks, FIFO idle-first shortfall redemptions, and InventoryManager backing.
 *
 * ============================================================================
 * HOW TO RUN & VALIDATE AUDIT TRACES + GLOBAL INVARIANTS
 * ============================================================================
 * 1. Standard run (global `afterEach` protocol invariants run silently on every test):
 *      npx hardhat test ./test/TestAaveV4Adapter.ts
 *
 * 2. Full state-delta & invariant audit trace (prints per-step delta boxes + `afterEach`
 *    summaries to stdout and writes `coverage/audit-trace.md` & `coverage/audit-trace.jsonl`):
 *      AUDIT_TRACE=true npx hardhat test ./test/TestAaveV4Adapter.ts
 *
 * 3. Verbose debug logs (existing `debugLog` output + audit boxes):
 *      TEST_DEBUG=true npx hardhat test ./test/TestAaveV4Adapter.ts
 *
 * 4. Non-strict diagnostic mode (logs invariant violations as warnings without failing tests):
 *      AUDIT_TRACE=true AUDIT_STRICT=false npx hardhat test ./test/TestAaveV4Adapter.ts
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
    AaveV4Adapter,
    InventoryManager,
    MockAaveV4Hub,
    MockAaveV4Spoke,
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
// RUN : TEST_DEBUG=true npx hardhat test ./test/TestAaveV4Adapter.ts
const debugLog = (...args: any[]) => {
    if (DEBUG) console.log(...args);
};
const fmt = (v: BigNumber, dec = 18) => `${ethers.utils.formatUnits(v, dec)} (${v.toString()} raw)`;

describe("AaveV4Adapter", () => {
    let portfolioBase: PortfolioMain;
    let portfolioSub: PortfolioSub;
    let inventoryManager: InventoryManager;
    let baseChainListOrgId: number;

    let aaveV4Adapter: AaveV4Adapter;
    let mockAaveV4Hub: MockAaveV4Hub;
    let mockAaveV4Spoke: MockAaveV4Spoke;
    let weth: MockWrappedToken;
    let USDCBase: MockToken;

    let wethReserveId: BigNumber;
    let usdcReserveId: BigNumber;

    let owner: SignerWithAddress;
    let admin: SignerWithAddress;
    let trader1: SignerWithAddress;
    let other1: SignerWithAddress;

    const token_decimals = 6;
    const WETHB = Utils.fromUtf8("WETHB");
    const ETHB = Utils.fromUtf8("ETHB");
    const USDC = Utils.fromUtf8("USDC");

    // Helper to simulate Aave V4 yield accrual on MockAaveV4Spoke + MockAaveV4Hub
    const accrueAaveV4Yield = async (
        token: MockToken | MockWrappedToken,
        recipient: string,
        amount: BigNumber
    ) => {
        if (token.address.toLowerCase() === weth.address.toLowerCase()) {
            await weth.connect(owner).deposit({ value: amount });
        } else {
            await (token as MockToken).connect(owner).mint(owner.address, amount);
        }
        await token.connect(owner).approve(mockAaveV4Spoke.address, amount);
        await mockAaveV4Spoke.connect(owner).accrueYield(token.address, recipient, amount);
    };

    // Helper to locate userSupplied[reserveId][account] storage slot on MockAaveV4Spoke
    const findUserSuppliedSlotKey = async (
        spokeAddr: string,
        reserveId: BigNumber,
        account: string,
        expectedVal: BigNumber
    ): Promise<string> => {
        const expectedHex = ethers.utils.hexZeroPad(expectedVal.toHexString(), 32);
        for (let slot = 0; slot <= 15; slot++) {
            const outer = ethers.utils.solidityKeccak256(["uint256", "uint256"], [reserveId, slot]);
            const candidate = ethers.utils.solidityKeccak256(["uint256", "uint256"], [account, outer]);
            if ((await ethers.provider.getStorageAt(spokeAddr, candidate)) === expectedHex) {
                return candidate;
            }
        }
        throw new Error("userSupplied slotKey not found");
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
        portfolioBase = portfolioContracts.portfolioBase.portfolioMain;
        portfolioSub = portfolioContracts.portfolioSub;
        inventoryManager = portfolioContracts.inventoryManager;
        baseChainListOrgId = f.getChains().baseChain.chainListOrgId;

        if (
            !portfolioContracts.portfolioBase.wrappedNative ||
            !portfolioContracts.portfolioBase.aaveV4Adapter ||
            !portfolioContracts.portfolioBase.mockAaveV4Hub ||
            !portfolioContracts.portfolioBase.mockAaveV4Spoke
        ) {
            throw new Error("Base portfolio must have wrappedNative and AaveV4Adapter deployed");
        }

        weth = portfolioContracts.portfolioBase.wrappedNative;
        aaveV4Adapter = portfolioContracts.portfolioBase.aaveV4Adapter;
        mockAaveV4Hub = portfolioContracts.portfolioBase.mockAaveV4Hub;
        mockAaveV4Spoke = portfolioContracts.portfolioBase.mockAaveV4Spoke;

        // Set gasSwapRatio to 0.01 WETHB so minDeposit * 50 (H) = 0.95 WETHB and enable 80% staking
        await portfolioBase.setBridgeParam(WETHB, 0, Utils.toWei("0.01"), false);
        await portfolioBase.setYieldStakeBps(WETHB, 8000);
        wethReserveId = await mockAaveV4Spoke.tokenToReserveId(weth.address);

        // Deploy & register 6-decimal USDC on Base PortfolioMain/Sub and Aave V4 Spoke/Hub
        USDCBase = await f.deployMockToken("USDC", token_decimals);
        await f.addToken(portfolioBase, portfolioSub, USDCBase, 0.5, 0, true, 0, "USDC");
        usdcReserveId = await f.addAaveV4TokenMarket(
            portfolioBase,
            aaveV4Adapter,
            mockAaveV4Spoke,
            USDCBase,
            8000
        );
    });

    // Global afterEach invariant hook across all Base PortfolioMain tokens & AaveV4Adapter
    registerGlobalInvariantHooks(() => ({
        label: "BASE-AAVE-V4",
        portfolioMain: portfolioBase,
        inventoryManager,
        yieldAdapter: aaveV4Adapter,
        chainListOrgId: baseChainListOrgId,
    }));

    const wethbCtx = (traderAddr = trader1.address): AuditAssetContext => ({
        portfolioMain: portfolioBase,
        portfolioSub,
        inventoryManager,
        yieldAdapter: aaveV4Adapter,
        hostSymbol: WETHB,
        subSymbol: ETHB,
        symbolId: Utils.fromUtf8("WETHB" + baseChainListOrgId),
        underlyingAddress: weth.address,
        decimals: 18,
        trader: traderAddr,
    });

    const usdcCtx = (traderAddr = trader1.address): AuditAssetContext => ({
        portfolioMain: portfolioBase,
        portfolioSub,
        inventoryManager,
        yieldAdapter: aaveV4Adapter,
        hostSymbol: USDC,
        subSymbol: USDC,
        symbolId: Utils.fromUtf8("USDC" + baseChainListOrgId),
        underlyingAddress: USDCBase.address,
        decimals: token_decimals,
        trader: traderAddr,
    });

    it("Should enforce initialization, admin, role management, defaultSpoke, and pause guards", async () => {
        debugLog("\n=== [AaveV4 Test 1] Initialization, Admin, Role Management & Pause Guards ===");

        await expect(
            aaveV4Adapter.initialize(portfolioBase.address, mockAaveV4Spoke.address)
        ).to.be.reverted;

        const AaveV4AdapterFactory = await ethers.getContractFactory("AaveV4Adapter");
        await expect(
            upgrades.deployProxy(
                AaveV4AdapterFactory,
                [ethers.constants.AddressZero, mockAaveV4Spoke.address],
                { kind: "transparent" }
            )
        ).to.be.revertedWithCustomError(aaveV4Adapter, "ZeroAddress");

        const zeroSpokeAdapter = (await upgrades.deployProxy(
            AaveV4AdapterFactory,
            [portfolioBase.address, ethers.constants.AddressZero],
            { kind: "transparent" }
        )) as AaveV4Adapter;
        expect(await zeroSpokeAdapter.defaultSpoke()).to.equal(ethers.constants.AddressZero);
        await expect(zeroSpokeAdapter.setDefaultSpoke(ethers.constants.AddressZero))
            .to.be.revertedWithCustomError(zeroSpokeAdapter, "ZeroAddress");
        await expect(zeroSpokeAdapter.connect(trader1).setDefaultSpoke(mockAaveV4Spoke.address)).to.be.reverted;
        await zeroSpokeAdapter.setDefaultSpoke(mockAaveV4Spoke.address);
        expect(await zeroSpokeAdapter.defaultSpoke()).to.equal(mockAaveV4Spoke.address);
        debugLog("1.1 Initializer guards & setDefaultSpoke verified ->", await zeroSpokeAdapter.defaultSpoke());

        const adminRole = await aaveV4Adapter.DEFAULT_ADMIN_ROLE();
        const keeperRole = await aaveV4Adapter.KEEPER_ROLE();
        await expect(aaveV4Adapter.revokeRole(adminRole, ethers.constants.AddressZero))
            .to.be.revertedWithCustomError(aaveV4Adapter, "ZeroAddress");

        await aaveV4Adapter.grantRole(adminRole, admin.address);
        await aaveV4Adapter.revokeRole(adminRole, admin.address);
        await aaveV4Adapter.grantRole(keeperRole, other1.address);

        await expect(aaveV4Adapter.connect(trader1).setPortfolioMain(other1.address)).to.be.reverted;
        await expect(aaveV4Adapter.connect(trader1).setSupportedToken(weth.address, false)).to.be.reverted;
        await expect(
            aaveV4Adapter.connect(trader1).setSupportedMarket(weth.address, mockAaveV4Spoke.address, wethReserveId, false)
        ).to.be.reverted;
        await expect(aaveV4Adapter.connect(trader1).pause()).to.be.reverted;
        await expect(aaveV4Adapter.setPortfolioMain(ethers.constants.AddressZero))
            .to.be.revertedWithCustomError(aaveV4Adapter, "ZeroAddress");

        await expect(aaveV4Adapter.connect(trader1).onWithdraw(weth.address, 100))
            .to.be.revertedWithCustomError(aaveV4Adapter, "UnauthorizedCaller");
        await expect(
            portfolioBase.connect(trader1).creditYieldToBridgeFees(WETHB, 100)
        ).to.be.revertedWithCustomError(portfolioBase, "OnlyAdmin");

        // Vault Buffer: 100 ETHB deposit stays idle until keeper calls rebalanceYield(WETHB)
        await f.depositNative(portfolioBase, trader1, "100");
        debugLog(
            "1.2a After 100 ETHB deposit (before rebalance) -> staked:",
            fmt(await aaveV4Adapter.principalStaked(weth.address)),
            "| idleWeth:",
            fmt(await weth.balanceOf(portfolioBase.address))
        );
        expect(await aaveV4Adapter.principalStaked(weth.address)).to.equal(0);
        expect(await weth.balanceOf(portfolioBase.address)).to.equal(Utils.toWei("100"));

        await aaveV4Adapter.connect(other1).rebalanceYield(WETHB);
        debugLog(
            "1.2b After keeper rebalanceYield(WETHB) -> staked:",
            fmt(await aaveV4Adapter.principalStaked(weth.address)),
            "| idleWeth:",
            fmt(await weth.balanceOf(portfolioBase.address))
        );
        expect(await aaveV4Adapter.principalStaked(weth.address)).to.equal(Utils.toWei("80"));

        await aaveV4Adapter.pause();
        expect(await aaveV4Adapter.paused()).to.be.true;
        await expect(aaveV4Adapter.connect(other1).rebalanceYield(WETHB)).to.be.reverted;
        await expect(aaveV4Adapter.connect(other1).harvestYield(WETHB)).to.be.reverted;

        // Paused 50 ETHB withdraw (> 20 WETHB idle -> 30 WETHB shortfall redeemed from Aave V4)
        await f.withdrawTokenToDst(portfolioSub, trader1, ETHB, 18, "50", f.getChains().baseChain.chainListOrgId);
        debugLog(
            "1.3 Paused 50 ETHB withdraw (shortfall=30) -> staked:",
            fmt(await aaveV4Adapter.principalStaked(weth.address)),
            "| idleWeth:",
            fmt(await weth.balanceOf(portfolioBase.address))
        );
        expect(await aaveV4Adapter.principalStaked(weth.address)).to.equal(Utils.toWei("50"));
        expect(await weth.balanceOf(portfolioBase.address)).to.equal(0);

        await aaveV4Adapter.unpause();
        expect(await aaveV4Adapter.paused()).to.be.false;
    });

    it("Should validate Spoke/Reserve configuration, principalStaked guards, and zero/insufficient withdrawal guards", async () => {
        debugLog("\n=== [AaveV4 Test 2] Spoke/Reserve Config, principalStaked Guard & Withdrawal Validation ===");
        const unconfiguredToken = await f.deployMockToken("UNCFG", 18);

        expect(await aaveV4Adapter.isTokenSupported(unconfiguredToken.address)).to.be.false;
        expect(await aaveV4Adapter.getTotalUnderlying(unconfiguredToken.address)).to.equal(0);
        expect(await aaveV4Adapter.getAvailableLiquidity(unconfiguredToken.address)).to.equal(0);
        expect(await aaveV4Adapter.callStatic.getAccruedYield(unconfiguredToken.address)).to.equal(0);

        await expect(aaveV4Adapter.setSupportedToken(ethers.constants.AddressZero, true))
            .to.be.revertedWithCustomError(aaveV4Adapter, "InvalidMarketConfiguration");
        await expect(aaveV4Adapter.setSupportedToken(unconfiguredToken.address, true))
            .to.be.revertedWithCustomError(aaveV4Adapter, "InvalidMarketConfiguration");
        await expect(
            aaveV4Adapter.setSupportedMarket(ethers.constants.AddressZero, mockAaveV4Spoke.address, 0, true)
        ).to.be.revertedWithCustomError(aaveV4Adapter, "InvalidMarketConfiguration");
        await expect(
            aaveV4Adapter.setSupportedMarket(weth.address, mockAaveV4Spoke.address, usdcReserveId, true)
        ).to.be.revertedWithCustomError(aaveV4Adapter, "InvalidMarketConfiguration");

        await auditStep("2.0 Deposit 100 ETHB -> idle WETHB", wethbCtx(), async () =>
            f.depositNative(portfolioBase, trader1, "100")
        );
        await auditStep("2.1 Keeper rebalanceYield(WETHB) at 8000 bps", wethbCtx(), async () =>
            aaveV4Adapter.rebalanceYield(WETHB)
        );
        debugLog("2.1 Deposited & rebalanced 100 ETHB -> staked:", fmt(await aaveV4Adapter.principalStaked(weth.address)));
        expect(await aaveV4Adapter.principalStaked(weth.address)).to.equal(Utils.toWei("80"));

        await expect(aaveV4Adapter.setSupportedToken(weth.address, false))
            .to.be.revertedWithCustomError(aaveV4Adapter, "InvalidMarketConfiguration");
        await expect(
            aaveV4Adapter.setSupportedMarket(weth.address, mockAaveV4Spoke.address, wethReserveId, false)
        ).to.be.revertedWithCustomError(aaveV4Adapter, "InvalidMarketConfiguration");

        await aaveV4Adapter.withdrawPrincipalToPortfolio(weth.address);
        expect(await aaveV4Adapter.isTokenSupported(weth.address)).to.be.true;
        await expect(aaveV4Adapter.setSupportedToken(weth.address, false))
            .to.emit(aaveV4Adapter, "MarketUpdated")
            .withArgs(weth.address, ethers.constants.AddressZero);
        expect(await aaveV4Adapter.isTokenSupported(weth.address)).to.be.false;

        await expect(aaveV4Adapter.setSupportedMarket(weth.address, ethers.constants.AddressZero, wethReserveId, true))
            .to.emit(aaveV4Adapter, "MarketUpdated")
            .withArgs(weth.address, mockAaveV4Spoke.address);
        expect(await aaveV4Adapter.isTokenSupported(weth.address)).to.be.true;
        debugLog("2.2 Unwound, disabled, and re-enabled WETHB reserve on Spoke:", mockAaveV4Spoke.address);

        await ethers.provider.send("hardhat_impersonateAccount", [portfolioBase.address]);
        const portfolioSigner = await ethers.getSigner(portfolioBase.address);
        await f.setHardhatBalance(portfolioSigner, Utils.toWei("10"));

        await expect(aaveV4Adapter.connect(portfolioSigner).onWithdraw(weth.address, 0))
            .to.be.revertedWithCustomError(aaveV4Adapter, "ZeroAmount");
        await expect(aaveV4Adapter.connect(portfolioSigner).onWithdraw(weth.address, Utils.toWei("1")))
            .to.be.revertedWithCustomError(aaveV4Adapter, "InsufficientPrincipal");

        await ethers.provider.send("hardhat_stopImpersonatingAccount", [portfolioBase.address]);
        debugLog("2.3 Zero & insufficient withdrawal guards verified");
    });

    it("Should keep deposits idle until keeper rebalance and pay shortfalls cleanly across target-bps changes", async () => {
        debugLog("\n=== [AaveV4 Test 3] Keeper-Driven Vault Buffer Deposit, Rebalance & Shortfall Withdrawal ===");
        const { baseChain } = f.getChains();

        await auditStep("3.1a Deposit 100 ETHB -> idle WETHB", wethbCtx(), async () =>
            f.depositNative(portfolioBase, trader1, "100")
        );
        await auditStep("3.1b Keeper rebalanceYield(WETHB) at 8000 bps", wethbCtx(), async () =>
            aaveV4Adapter.rebalanceYield(WETHB)
        );
        expect(await aaveV4Adapter.principalStaked(weth.address)).to.equal(Utils.toWei("80"));
        expect(await weth.balanceOf(portfolioBase.address)).to.equal(Utils.toWei("20"));

        await portfolioBase.setYieldStakeBps(WETHB, 9000);
        await auditStep("3.2a Deposit 50 ETHB (stays idle before rebalance)", wethbCtx(), async () =>
            f.depositNative(portfolioBase, trader1, "50")
        );
        expect(await aaveV4Adapter.principalStaked(weth.address)).to.equal(Utils.toWei("80"));
        expect(await weth.balanceOf(portfolioBase.address)).to.equal(Utils.toWei("70"));

        await auditStep("3.2b Keeper rebalanceYield(WETHB) at 9000 bps", wethbCtx(), async () =>
            aaveV4Adapter.rebalanceYield(WETHB)
        );
        expect(await aaveV4Adapter.principalStaked(weth.address)).to.equal(Utils.toWei("135"));
        expect(await weth.balanceOf(portfolioBase.address)).to.equal(Utils.toWei("15"));

        await portfolioBase.setYieldStakeBps(WETHB, 2000);
        await auditStep("3.3a Shortfall withdraw 50 ETHB", wethbCtx(), async () =>
            f.withdrawTokenToDst(portfolioSub, trader1, ETHB, 18, "50", baseChain.chainListOrgId)
        );
        expect(await aaveV4Adapter.principalStaked(weth.address)).to.equal(Utils.toWei("100"));
        expect(await weth.balanceOf(portfolioBase.address)).to.equal(0);

        await auditStep("3.3b Keeper rebalanceYield(WETHB) unwind to 2000 bps", wethbCtx(), async () =>
            aaveV4Adapter.rebalanceYield(WETHB)
        );
        expect(await aaveV4Adapter.principalStaked(weth.address)).to.equal(Utils.toWei("20"));
        expect(await weth.balanceOf(portfolioBase.address)).to.equal(Utils.toWei("80"));
    });

    it("Should handle native ETHB deposit -> WETHB staking, Hub/Spoke yield harvest to bridgeFeeCollected, rebalance, and conditional unwrap", async () => {
        debugLog("\n=== [AaveV4 Test 4] WETHB Staking, Yield Harvest, Rebalance & Conditional Unwrap ===");
        const { baseChain } = f.getChains();

        await auditStep("4.0a Deposit 100 ETHB -> idle WETHB", wethbCtx(), async () =>
            f.depositNative(portfolioBase, trader1, "100")
        );
        await auditStep("4.0b Keeper rebalanceYield(WETHB) at 8000 bps", wethbCtx(), async () =>
            aaveV4Adapter.rebalanceYield(WETHB)
        );
        expect(await weth.balanceOf(portfolioBase.address)).to.equal(Utils.toWei("20"));
        expect(await ethers.provider.getBalance(portfolioBase.address)).to.equal(0);
        expect(await aaveV4Adapter.principalStaked(weth.address)).to.equal(Utils.toWei("80"));
        expect(await aaveV4Adapter.getTotalUnderlying(weth.address)).to.equal(Utils.toWei("80"));
        expect(await aaveV4Adapter.getAvailableLiquidity(weth.address)).to.equal(Utils.toWei("80"));

        await expect(aaveV4Adapter.harvestYield(WETHB))
            .to.be.revertedWithCustomError(aaveV4Adapter, "NoYieldAvailable");

        await accrueAaveV4Yield(weth, aaveV4Adapter.address, Utils.toWei("3"));

        expect(await aaveV4Adapter.getTotalUnderlying(weth.address)).to.equal(Utils.toWei("83"));
        expect(await aaveV4Adapter.callStatic.getAccruedYieldBySymbol(WETHB)).to.equal(Utils.toWei("3"));

        const expectedHarvest = Utils.toWei("3").sub(1);
        await auditStep("4.1 Harvest 3 WETHB Spoke/Hub yield -> bridgeFeeCollected", wethbCtx(), async () => {
            const tx = await aaveV4Adapter.harvestYield(WETHB);
            await expect(tx)
                .to.emit(aaveV4Adapter, "YieldHarvested")
                .withArgs(WETHB, weth.address, expectedHarvest, expectedHarvest);
            return tx;
        });

        expect(await aaveV4Adapter.principalStaked(weth.address)).to.equal(Utils.toWei("80"));
        expect(await aaveV4Adapter.totalYieldWithdrawn(weth.address)).to.equal(expectedHarvest);
        expect(await portfolioBase.bridgeFeeCollected(WETHB)).to.equal(expectedHarvest);
        expect(await weth.balanceOf(portfolioBase.address)).to.equal(Utils.toWei("20").add(expectedHarvest));

        await portfolioBase.setYieldStakeBps(WETHB, 9000);
        await auditStep("4.2 Rebalance WETHB upward to 90% (reservedFees untouched)", wethbCtx(), async () =>
            aaveV4Adapter.rebalanceYield(WETHB)
        );
        expect(await aaveV4Adapter.principalStaked(weth.address)).to.equal(Utils.toWei("90"));
        expect(await weth.balanceOf(portfolioBase.address)).to.equal(Utils.toWei("10").add(expectedHarvest));

        await portfolioBase.setYieldStakeBps(WETHB, 5000);
        await auditStep("4.3 Rebalance WETHB downward to 50%", wethbCtx(), async () =>
            aaveV4Adapter.rebalanceYield(WETHB)
        );
        expect(await aaveV4Adapter.principalStaked(weth.address)).to.equal(Utils.toWei("50"));
        expect(await weth.balanceOf(portfolioBase.address)).to.equal(Utils.toWei("50").add(expectedHarvest));

        await portfolioBase.setYieldStakeBps(WETHB, 0);
        await auditStep("4.4 Rebalance WETHB unwind to 0%", wethbCtx(), async () =>
            aaveV4Adapter.rebalanceYield(WETHB)
        );
        expect(await aaveV4Adapter.principalStaked(weth.address)).to.equal(0);
        expect(await weth.balanceOf(portfolioBase.address)).to.equal(Utils.toWei("100").add(expectedHarvest));

        const wethBalBefore = await weth.balanceOf(trader1.address);
        await auditStep("4.5a Withdraw 50 ETHB as ERC-20 WETHB", wethbCtx(), async () =>
            f.withdrawTokenToDst(portfolioSub, trader1, ETHB, 18, "50", baseChain.chainListOrgId)
        );
        expect((await weth.balanceOf(trader1.address)).sub(wethBalBefore)).to.equal(Utils.toWei("50"));

        const ethBalBefore = await ethers.provider.getBalance(trader1.address);
        const unwrapTx = await auditStep("4.5b Withdraw 30 ETHB with Options.UNWRAP (0x02)", wethbCtx(), async () =>
            f.withdrawTokenToDst(
                portfolioSub,
                trader1,
                ETHB,
                18,
                "30",
                baseChain.chainListOrgId,
                0,
                "0x02"
            )
        );
        const unwrapReceipt = await unwrapTx.wait();
        const unwrapGas = unwrapReceipt.gasUsed.mul(unwrapReceipt.effectiveGasPrice);
        const nativeReceived = (await ethers.provider.getBalance(trader1.address)).add(unwrapGas).sub(ethBalBefore);
        expect(nativeReceived).to.equal(Utils.toWei("30"));

        await auditStep("4.6 Collect harvested WETHB bridge fees", wethbCtx(), async () =>
            portfolioBase.collectBridgeFees([WETHB])
        );
        expect(await portfolioBase.bridgeFeeCollected(WETHB)).to.equal(0);
        expect(await weth.balanceOf(portfolioBase.address)).to.equal(Utils.toWei("20"));
    });

    it("Should handle ERC20 Aave V4 lifecycle, Spoke/Hub yield harvest to bridgeFeeCollected, rebalance, and withdrawal", async () => {
        debugLog("\n=== [AaveV4 Test 5] ERC-20 (6-dec USDC) Aave V4 Lifecycle ===");
        const { baseChain } = f.getChains();

        await USDCBase.mint(trader1.address, Utils.parseUnits("100", token_decimals));
        await auditStep("5.1a Deposit 100 USDC (6d)", usdcCtx(), async () =>
            f.depositToken(portfolioBase, trader1, USDCBase, token_decimals, USDC, "100")
        );
        await auditStep("5.1b Keeper rebalanceYield(USDC) at 8000 bps", usdcCtx(), async () =>
            aaveV4Adapter.rebalanceYield(USDC)
        );

        expect(await USDCBase.balanceOf(portfolioBase.address)).to.equal(Utils.parseUnits("20", token_decimals));
        expect(await aaveV4Adapter.principalStaked(USDCBase.address)).to.equal(Utils.parseUnits("80", token_decimals));
        expect(await aaveV4Adapter.getTotalUnderlying(USDCBase.address)).to.equal(Utils.parseUnits("80", token_decimals));
        expect(await USDCBase.allowance(aaveV4Adapter.address, mockAaveV4Spoke.address)).to.equal(0);

        const yieldAccrued = Utils.parseUnits("6.5", token_decimals);
        const expectedHarvest = yieldAccrued.sub(1);
        await accrueAaveV4Yield(USDCBase, aaveV4Adapter.address, yieldAccrued);

        await auditStep("5.2 Harvest 6.5 USDC (6d) yield -> bridgeFeeCollected", usdcCtx(), async () =>
            aaveV4Adapter.harvestYield(USDC)
        );

        expect(await aaveV4Adapter.principalStaked(USDCBase.address)).to.equal(Utils.parseUnits("80", token_decimals));
        expect(await aaveV4Adapter.totalYieldWithdrawn(USDCBase.address)).to.equal(expectedHarvest);
        expect(await portfolioBase.bridgeFeeCollected(USDC)).to.equal(expectedHarvest);

        await portfolioBase.setYieldStakeBps(USDC, 5000);
        await auditStep("5.3 Rebalance USDC (6d) to 50%", usdcCtx(), async () =>
            aaveV4Adapter.rebalanceYield(USDC)
        );
        expect(await aaveV4Adapter.principalStaked(USDCBase.address)).to.equal(Utils.parseUnits("50", token_decimals));
        expect(await USDCBase.balanceOf(portfolioBase.address)).to.equal(Utils.parseUnits("50", token_decimals).add(expectedHarvest));

        await auditStep("5.4 Full 100 USDC (6d) user withdrawal", usdcCtx(), async () =>
            f.withdrawTokenToDst(portfolioSub, trader1, USDC, token_decimals, "100", baseChain.chainListOrgId)
        );
        expect(await aaveV4Adapter.principalStaked(USDCBase.address)).to.equal(0);
        expect(await USDCBase.balanceOf(portfolioBase.address)).to.equal(expectedHarvest);

        await auditStep("5.5 Collect harvested USDC (6d) bridge fees", usdcCtx(), async () =>
            portfolioBase.collectBridgeFees([USDC])
        );
        expect(await portfolioBase.bridgeFeeCollected(USDC)).to.equal(0);
        expect(await USDCBase.balanceOf(portfolioBase.address)).to.equal(0);
    });

    it("Should reconcile supply truncation via rebalanceYield, clamp rounding drift, and protect principal on tiny harvests", async () => {
        debugLog("\n=== [AaveV4 Test 6] Stateless Supply Truncation, Drift Clamp & Tiny Harvest Guard ===");
        await f.depositNative(portfolioBase, trader1, "100");
        await aaveV4Adapter.rebalanceYield(WETHB);
        expect(await aaveV4Adapter.principalStaked(weth.address)).to.equal(Utils.toWei("80"));

        await ethers.provider.send("hardhat_impersonateAccount", [portfolioBase.address]);
        const portfolioSigner = await ethers.getSigner(portfolioBase.address);
        await f.setHardhatBalance(portfolioSigner, Utils.toWei("1"));

        // 1. Reduce adapter's supplied position by 1 wei to simulate share-math 1-wei rounding deficit
        const slotKey80 = await findUserSuppliedSlotKey(
            mockAaveV4Spoke.address,
            wethReserveId,
            aaveV4Adapter.address,
            Utils.toWei("80")
        );
        await ethers.provider.send("hardhat_setStorageAt", [
            mockAaveV4Spoke.address,
            slotKey80,
            ethers.utils.hexZeroPad(Utils.toWei("80").sub(1).toHexString(), 32),
        ]);

        const expectedWithdrawn = Utils.toWei("80").sub(1);
        await expect(aaveV4Adapter.connect(portfolioSigner).onWithdraw(weth.address, Utils.toWei("80")))
            .to.emit(aaveV4Adapter, "Withdrawn")
            .withArgs(weth.address, expectedWithdrawn);
        debugLog("6.1 Full 80 WETHB withdraw w/ 1-wei deficit -> redeemed:", fmt(expectedWithdrawn), "| principal:", fmt(await aaveV4Adapter.principalStaked(weth.address)));
        expect(await aaveV4Adapter.principalStaked(weth.address)).to.equal(0);

        // 2. Test supply truncation within dust tolerance vs exceeding _maxRoundingDust via rebalanceYield
        await mockAaveV4Spoke.setSupplyTruncation(wethReserveId, BigNumber.from("100000000001"));
        await expect(aaveV4Adapter.rebalanceYield(WETHB))
            .to.be.revertedWithCustomError(aaveV4Adapter, "MintFailed");
        debugLog("6.2a Excessive supply truncation (> 1e11 wei) reverted with MintFailed");

        await mockAaveV4Spoke.setSupplyTruncation(wethReserveId, 5);
        await aaveV4Adapter.rebalanceYield(WETHB);
        await mockAaveV4Spoke.setSupplyTruncation(wethReserveId, 0);
        const curSupplied = await aaveV4Adapter.getTotalUnderlying(weth.address);
        debugLog("6.2b Rebalance w/ 5-wei supply truncation -> staked:", fmt(await aaveV4Adapter.principalStaked(weth.address)));
        expect(await aaveV4Adapter.principalStaked(weth.address)).to.equal(curSupplied);

        // 3. Simulate 2-wei downward drift on partial withdrawal -> clamps principalStaked down by 2 wei
        const slotKeyCur = await findUserSuppliedSlotKey(
            mockAaveV4Spoke.address,
            wethReserveId,
            aaveV4Adapter.address,
            curSupplied
        );
        await ethers.provider.send("hardhat_setStorageAt", [
            mockAaveV4Spoke.address,
            slotKeyCur,
            ethers.utils.hexZeroPad(curSupplied.sub(2).toHexString(), 32),
        ]);

        await aaveV4Adapter.connect(portfolioSigner).onWithdraw(weth.address, Utils.toWei("40"));
        const expectedClamped = curSupplied.sub(2).sub(Utils.toWei("40"));
        debugLog("6.3 After 2-wei drift partial withdraw -> principal clamped to:", fmt(await aaveV4Adapter.principalStaked(weth.address)));
        expect(await aaveV4Adapter.principalStaked(weth.address)).to.equal(expectedClamped);

        // 4. Accrue 10 wei of yield and harvest (leaves 1-wei cushion -> totalUnderlying == principalStaked + 1)
        await accrueAaveV4Yield(weth, aaveV4Adapter.address, BigNumber.from(10));
        await aaveV4Adapter.harvestYield(WETHB);

        // 5. Simulate extra share burn eating 2 extra wei on tiny harvest
        await accrueAaveV4Yield(weth, aaveV4Adapter.address, BigNumber.from(1));
        await mockAaveV4Spoke.setBurnExtraOnWithdraw(wethReserveId, 2);

        const principalBeforeHarvest = await aaveV4Adapter.principalStaked(weth.address);
        await expect(aaveV4Adapter.harvestYield(WETHB))
            .to.be.revertedWithCustomError(aaveV4Adapter, "NoYieldAvailable");
        expect(await aaveV4Adapter.principalStaked(weth.address)).to.equal(principalBeforeHarvest);

        await mockAaveV4Spoke.setBurnExtraOnWithdraw(wethReserveId, 0);
        await aaveV4Adapter.withdrawPrincipalToPortfolio(weth.address);
        expect(await aaveV4Adapter.principalStaked(weth.address)).to.equal(0);
        await ethers.provider.send("hardhat_stopImpersonatingAccount", [portfolioBase.address]);
    });

    it("Should pay <=idle withdrawals from idle, pull exact shortfall on partial Hub illiquidity, and revert cleanly when Hub cash < shortfall", async () => {
        markSyntheticDriftTest(); // Direct processXFerPayload bypasses Subnet/InventoryManager burn
        debugLog("\n=== [AaveV4 Test 7] FIFO Idle-First Fast-Path & Exact Shortfall Redemption on Hub Illiquidity ===");
        const { baseChain } = f.getChains();

        await f.depositNative(portfolioBase, trader1, "100");
        await aaveV4Adapter.rebalanceYield(WETHB);
        expect(await aaveV4Adapter.principalStaked(weth.address)).to.equal(Utils.toWei("80"));

        // Healthy market: withdrawals <= idle pay straight from idle even when bps=0
        await portfolioBase.setYieldStakeBps(WETHB, 0);
        await f.withdrawTokenToDst(portfolioSub, trader1, ETHB, 18, "1.5", baseChain.chainListOrgId);
        debugLog("7.1 Healthy idle withdraw (1.5 ETHB <= 20 idle) -> staked unchanged:", fmt(await aaveV4Adapter.principalStaked(weth.address)));
        expect(await aaveV4Adapter.principalStaked(weth.address)).to.equal(Utils.toWei("80"));
        expect(await weth.balanceOf(portfolioBase.address)).to.equal(Utils.toWei("18.5"));

        // Keeper unwinds at 0 bps, then user withdraws another 0.5 ETHB
        await aaveV4Adapter.rebalanceYield(WETHB);
        expect(await aaveV4Adapter.principalStaked(weth.address)).to.equal(0);
        await f.withdrawTokenToDst(portfolioSub, trader1, ETHB, 18, "0.5", baseChain.chainListOrgId);
        expect(await weth.balanceOf(portfolioBase.address)).to.equal(Utils.toWei("98"));

        // Re-stake at 8000 bps (78.4 staked, 19.6 idle)
        await portfolioBase.setYieldStakeBps(WETHB, 8000);
        await aaveV4Adapter.rebalanceYield(WETHB);
        const stakedBefore = await aaveV4Adapter.principalStaked(weth.address);
        const idleBefore = await weth.balanceOf(portfolioBase.address);
        debugLog("7.2 Re-staked at 80% -> staked:", fmt(stakedBefore), "| idle:", fmt(idleBefore));

        const withdrawQty = Utils.toWei("39.5");
        const shortfall = withdrawQty.sub(idleBefore); // 39.5 - 19.6 = 19.9 WETHB

        // 1. Drain Hub WETHB cash down to shortfall + 1 WETHB (20.9 WETHB):
        //    FIFO idle-first consumes all 19.6 WETHB idle + pulls exact 19.9 WETHB shortfall from Hub (leaving 1.0 WETHB in Hub)
        const hubCash = await weth.balanceOf(mockAaveV4Hub.address);
        const targetCash = shortfall.add(Utils.toWei("1"));
        expect(hubCash).to.be.gt(targetCash);
        const wethAssetId = await mockAaveV4Hub.tokenToAssetId(weth.address);
        await mockAaveV4Hub.transferOut(wethAssetId, owner.address, hubCash.sub(targetCash));

        await portfolioBase.grantRole(await portfolioBase.PORTFOLIO_BRIDGE_ROLE(), owner.address);
        const withdrawXfer = {
            nonce: 0,
            transaction: 0, // Tx.WITHDRAW
            trader: Utils.addressToBytes32(trader1.address),
            symbol: WETHB,
            quantity: withdrawQty,
            timestamp: BigNumber.from(await f.latestTime()),
            customdata: Utils.emptyCustomData(),
        };

        const traderWethBefore = await weth.balanceOf(trader1.address);
        await portfolioBase.processXFerPayload(withdrawXfer);

        debugLog(
            "7.3 After FIFO shortfall withdraw (19.6 idle + 19.9 Hub shortfall) -> staked:",
            fmt(await aaveV4Adapter.principalStaked(weth.address)),
            "| idle:",
            fmt(await weth.balanceOf(portfolioBase.address))
        );
        expect((await weth.balanceOf(trader1.address)).sub(traderWethBefore)).to.equal(withdrawQty);
        expect(await aaveV4Adapter.principalStaked(weth.address)).to.equal(stakedBefore.sub(shortfall));
        expect(await weth.balanceOf(portfolioBase.address)).to.equal(0);

        // 2. Hub now holds 1.0 WETHB cash (`idle == 0`):
        //    - Withdrawing 2 WETHB (`shortfall = 2 > 1.0` Hub cash) reverts cleanly for retry
        //    - Withdrawing 1 WETHB (`shortfall = 1 == 1.0` Hub cash) succeeds cleanly!
        await expect(
            portfolioBase.processXFerPayload({
                ...withdrawXfer,
                nonce: 1,
                quantity: Utils.toWei("2"),
            })
        ).to.be.reverted;

        await portfolioBase.processXFerPayload({
            ...withdrawXfer,
            nonce: 1,
            quantity: Utils.toWei("1"),
        });
        expect(await aaveV4Adapter.principalStaked(weth.address)).to.equal(stakedBefore.sub(shortfall).sub(Utils.toWei("1")));
        expect(await weth.balanceOf(portfolioBase.address)).to.equal(0);
    });

    it("Should sweep unsolicited tokens (non-tokenized V4 positions), enforce hasStakedPrincipal, and block detached adapter calls", async () => {
        debugLog("\n=== [AaveV4 Test 8] sweepToken, hasStakedPrincipal & Detached Adapter ===");
        const airdropToken = await f.deployMockToken("DROP", 18);

        await expect(aaveV4Adapter.connect(trader1).sweepToken(airdropToken.address, owner.address)).to.be.reverted;
        await expect(aaveV4Adapter.sweepToken(ethers.constants.AddressZero, owner.address))
            .to.be.revertedWithCustomError(aaveV4Adapter, "ZeroAddress");
        await expect(aaveV4Adapter.sweepToken(airdropToken.address, ethers.constants.AddressZero))
            .to.be.revertedWithCustomError(aaveV4Adapter, "ZeroAddress");

        await expect(aaveV4Adapter.sweepToken(airdropToken.address, owner.address))
            .to.not.emit(aaveV4Adapter, "RewardsClaimedAndSwept");

        await airdropToken.mint(aaveV4Adapter.address, Utils.toWei("7"));
        await expect(aaveV4Adapter.sweepToken(airdropToken.address, owner.address))
            .to.emit(aaveV4Adapter, "RewardsClaimedAndSwept")
            .withArgs(airdropToken.address, owner.address, Utils.toWei("7"));
        expect(await airdropToken.balanceOf(owner.address)).to.equal(Utils.toWei("7"));

        await f.depositNative(portfolioBase, trader1, "100");
        await aaveV4Adapter.rebalanceYield(WETHB);
        expect(await aaveV4Adapter.principalStaked(weth.address)).to.equal(Utils.toWei("80"));
        expect(await aaveV4Adapter.hasStakedPrincipal()).to.be.true;
        await expect(portfolioBase.setYieldAdapter(ethers.constants.AddressZero))
            .to.be.revertedWithCustomError(portfolioBase, "NonZeroBalance");

        await accrueAaveV4Yield(weth, aaveV4Adapter.address, Utils.toWei("1"));
        await aaveV4Adapter.withdrawPrincipalToPortfolio(weth.address);
        expect(await aaveV4Adapter.principalStaked(weth.address)).to.equal(0);
        expect(await weth.balanceOf(portfolioBase.address)).to.equal(Utils.toWei("100"));
        expect(await aaveV4Adapter.hasStakedPrincipal()).to.be.false;

        await aaveV4Adapter.harvestYield(WETHB);
        await aaveV4Adapter.withdrawPrincipalToPortfolio(weth.address);

        await portfolioBase.setYieldAdapter(ethers.constants.AddressZero);
        await expect(aaveV4Adapter.rebalanceYield(WETHB))
            .to.be.revertedWithCustomError(aaveV4Adapter, "AdapterNotActive");
        await expect(aaveV4Adapter.harvestYield(WETHB))
            .to.be.revertedWithCustomError(aaveV4Adapter, "AdapterNotActive");
        debugLog("8.1 sweepToken, unwind, harvest, and detached adapter guards verified");
    });

    it("Should cover multi-Spoke market reconfiguration, paused/frozen reserve guards, and Hub liquidity overrides", async () => {
        debugLog("\n=== [AaveV4 Test 9] Multi-Spoke Reconfiguration & Paused/Frozen Reserve Guards ===");
        const MockAaveV4SpokeFactory = await ethers.getContractFactory("MockAaveV4Spoke");
        const spoke2 = (await MockAaveV4SpokeFactory.deploy(mockAaveV4Hub.address)) as MockAaveV4Spoke;
        await spoke2.deployed();
        const dummyToken = await f.deployMockToken("DUMMY", 18);
        await spoke2.initReserve(dummyToken.address);
        const wethResIdSpoke2 = await spoke2.callStatic.initReserve(weth.address);
        await spoke2.initReserve(weth.address);

        await spoke2.setReserveStatus(wethResIdSpoke2, true, false);
        await expect(
            aaveV4Adapter.setSupportedMarket(weth.address, spoke2.address, wethResIdSpoke2, true)
        ).to.be.revertedWithCustomError(aaveV4Adapter, "InvalidMarketConfiguration");

        await spoke2.setReserveStatus(wethResIdSpoke2, false, true);
        await expect(
            aaveV4Adapter.setSupportedMarket(weth.address, spoke2.address, wethResIdSpoke2, true)
        ).to.be.revertedWithCustomError(aaveV4Adapter, "InvalidMarketConfiguration");

        await aaveV4Adapter.setDefaultSpoke(spoke2.address);
        await expect(aaveV4Adapter.setSupportedToken(weth.address, true))
            .to.be.revertedWithCustomError(aaveV4Adapter, "InvalidMarketConfiguration");
        await spoke2.setReserveStatus(wethResIdSpoke2, false, false);

        await f.depositNative(portfolioBase, trader1, "100");
        await aaveV4Adapter.rebalanceYield(WETHB);
        await expect(
            aaveV4Adapter.setSupportedMarket(weth.address, spoke2.address, wethResIdSpoke2, true)
        ).to.be.revertedWithCustomError(aaveV4Adapter, "InvalidMarketConfiguration");
        await expect(aaveV4Adapter.setSupportedToken(weth.address, true))
            .to.be.revertedWithCustomError(aaveV4Adapter, "InvalidMarketConfiguration");

        await accrueAaveV4Yield(weth, aaveV4Adapter.address, Utils.toWei("2"));
        await mockAaveV4Spoke.setReserveStatus(wethReserveId, true, false);
        expect(await aaveV4Adapter.getAvailableLiquidity(weth.address)).to.equal(0);
        expect(await aaveV4Adapter.callStatic.withdrawPrincipalToPortfolio(weth.address)).to.equal(0);
        await aaveV4Adapter.withdrawPrincipalToPortfolio(weth.address);
        expect(await aaveV4Adapter.principalStaked(weth.address)).to.equal(Utils.toWei("80"));
        await mockAaveV4Spoke.setReserveStatus(wethReserveId, false, false);

        const wethAssetId = await mockAaveV4Hub.tokenToAssetId(weth.address);
        await mockAaveV4Hub.setLiquidityOverride(wethAssetId, true, Utils.toWei("0.5"));
        expect(await aaveV4Adapter.getAvailableLiquidity(weth.address)).to.equal(Utils.toWei("0.5"));
        await aaveV4Adapter.harvestYield(WETHB);
        debugLog("9.1 Capped Hub liquidity harvest -> bridgeFeeCollected:", fmt(await portfolioBase.bridgeFeeCollected(WETHB)));
        expect(await portfolioBase.bridgeFeeCollected(WETHB)).to.equal(Utils.toWei("0.5"));
        await mockAaveV4Hub.setLiquidityOverride(wethAssetId, false, 0);

        await aaveV4Adapter.withdrawPrincipalToPortfolio(weth.address);
        await expect(aaveV4Adapter.setSupportedToken(weth.address, true))
            .to.emit(aaveV4Adapter, "MarketUpdated")
            .withArgs(weth.address, spoke2.address);
        debugLog("9.2 Switched WETHB market to spoke2 reserveId:", wethResIdSpoke2.toString());
    });

    it("Should cover unconfigured _withdraw, zero-spoke guards, idempotent market updates, and zero-supplied withdraw", async () => {
        markSyntheticDriftTest(); // Zeroes userSupplied storage slot directly via hardhat_setStorageAt
        debugLog("\n=== [AaveV4 Test 10] Edge Branches in setSupportedMarket, setSupportedToken & _withdraw ===");
        const unconfiguredToken = await f.deployMockToken("UNCFG", 18);
        const UNCFG = Utils.fromUtf8("UNCFG");
        await f.addToken(portfolioBase, portfolioSub, unconfiguredToken, 0.5, 0, true, 0, "UNCFG");

        const AaveV4AdapterFactory = await ethers.getContractFactory("AaveV4Adapter");
        const zeroSpokeAdapter = (await upgrades.deployProxy(
            AaveV4AdapterFactory,
            [portfolioBase.address, ethers.constants.AddressZero],
            { kind: "transparent" }
        )) as AaveV4Adapter;
        await expect(zeroSpokeAdapter.setSupportedToken(weth.address, true))
            .to.be.revertedWithCustomError(zeroSpokeAdapter, "ZeroAddress");
        await expect(zeroSpokeAdapter.setSupportedMarket(weth.address, ethers.constants.AddressZero, 0, true))
            .to.be.revertedWithCustomError(zeroSpokeAdapter, "ZeroAddress");

        await expect(aaveV4Adapter.setSupportedToken(weth.address, true))
            .to.emit(aaveV4Adapter, "MarketUpdated")
            .withArgs(weth.address, mockAaveV4Spoke.address);
        await expect(aaveV4Adapter.setSupportedMarket(weth.address, mockAaveV4Spoke.address, wethReserveId, true))
            .to.emit(aaveV4Adapter, "MarketUpdated")
            .withArgs(weth.address, mockAaveV4Spoke.address);
        await expect(aaveV4Adapter.setSupportedToken(unconfiguredToken.address, false))
            .to.emit(aaveV4Adapter, "MarketUpdated")
            .withArgs(unconfiguredToken.address, ethers.constants.AddressZero);
        await expect(aaveV4Adapter.setSupportedMarket(unconfiguredToken.address, ethers.constants.AddressZero, 0, false))
            .to.emit(aaveV4Adapter, "MarketUpdated")
            .withArgs(unconfiguredToken.address, ethers.constants.AddressZero);

        await expect(aaveV4Adapter.rebalanceYield(UNCFG))
            .to.be.revertedWithCustomError(aaveV4Adapter, "TokenNotSupported");

        await ethers.provider.send("hardhat_impersonateAccount", [portfolioBase.address]);
        const pmSigner = await ethers.getSigner(portfolioBase.address);
        await f.setHardhatBalance(pmSigner, Utils.toWei("1"));

        const probeHex = ethers.utils.hexZeroPad(Utils.toWei("123456789").toHexString(), 32);
        let principalSlot = -1;
        for (let slot = 0; slot <= 320; slot++) {
            const candidate = ethers.utils.solidityKeccak256(["uint256", "uint256"], [unconfiguredToken.address, slot]);
            const orig = await ethers.provider.getStorageAt(aaveV4Adapter.address, candidate);
            await ethers.provider.send("hardhat_setStorageAt", [aaveV4Adapter.address, candidate, probeHex]);
            if ((await aaveV4Adapter.principalStaked(unconfiguredToken.address)).eq(Utils.toWei("123456789"))) {
                principalSlot = slot;
                await ethers.provider.send("hardhat_setStorageAt", [aaveV4Adapter.address, candidate, orig]);
                break;
            }
            await ethers.provider.send("hardhat_setStorageAt", [aaveV4Adapter.address, candidate, orig]);
        }
        expect(principalSlot).to.be.gte(0);

        const uncfgPrincipalKey = ethers.utils.solidityKeccak256(
            ["uint256", "uint256"],
            [unconfiguredToken.address, principalSlot]
        );
        await ethers.provider.send("hardhat_setStorageAt", [
            aaveV4Adapter.address,
            uncfgPrincipalKey,
            ethers.utils.hexZeroPad(Utils.toWei("1").toHexString(), 32),
        ]);
        await expect(aaveV4Adapter.connect(pmSigner).onWithdraw(unconfiguredToken.address, Utils.toWei("1")))
            .to.be.revertedWithCustomError(aaveV4Adapter, "TokenNotSupported");
        await ethers.provider.send("hardhat_setStorageAt", [
            aaveV4Adapter.address,
            uncfgPrincipalKey,
            ethers.constants.HashZero,
        ]);

        // Zero userSupplied balance on active market returns 0 cleanly without emitting Withdrawn
        await USDCBase.mint(trader1.address, Utils.parseUnits("100", token_decimals));
        await f.depositToken(portfolioBase, trader1, USDCBase, token_decimals, USDC, "100");
        await aaveV4Adapter.rebalanceYield(USDC);
        const usdcSlotKey = await findUserSuppliedSlotKey(
            mockAaveV4Spoke.address,
            usdcReserveId,
            aaveV4Adapter.address,
            Utils.parseUnits("80", token_decimals)
        );
        await ethers.provider.send("hardhat_setStorageAt", [
            mockAaveV4Spoke.address,
            usdcSlotKey,
            ethers.constants.HashZero,
        ]);

        await expect(
            aaveV4Adapter.connect(pmSigner).onWithdraw(USDCBase.address, Utils.parseUnits("1", token_decimals))
        ).to.not.emit(aaveV4Adapter, "Withdrawn");
        expect(await aaveV4Adapter.principalStaked(USDCBase.address)).to.equal(0);

        await ethers.provider.send("hardhat_stopImpersonatingAccount", [portfolioBase.address]);
        debugLog("10.1 All setSupportedMarket/Token and _withdraw edge branches verified");
    });

    it("Should verify BaseYieldAdapter ERC-20 accounting, reservedFees exclusion, paused PM rebalance, and drift clamping on AaveV4Adapter", async () => {
        debugLog("\n=== [AaveV4 Test 11] BaseYieldAdapter ERC-20 Accounting & Drift Clamping ===");
        const { baseChain } = f.getChains();

        expect(await aaveV4Adapter.callStatic.hasStakedPrincipal()).to.be.false;
        await expect(aaveV4Adapter.rebalanceYield(WETHB))
            .to.emit(aaveV4Adapter, "Rebalanced")
            .withArgs(WETHB, weth.address, 0);

        await f.depositNative(portfolioBase, trader1, "100");
        await aaveV4Adapter.rebalanceYield(WETHB);
        await accrueAaveV4Yield(weth, aaveV4Adapter.address, Utils.toWei("5"));

        const expectedHarvest = Utils.toWei("5").sub(1);
        await aaveV4Adapter.harvestYield(WETHB);
        expect(await portfolioBase.bridgeFeeCollected(WETHB)).to.equal(expectedHarvest);

        await portfolioBase.setYieldStakeBps(WETHB, 10000);
        await aaveV4Adapter.rebalanceYield(WETHB);
        debugLog("11.1 100% rebalance -> staked:", fmt(await aaveV4Adapter.principalStaked(weth.address)), "| pmWeth:", fmt(await weth.balanceOf(portfolioBase.address)));
        expect(await aaveV4Adapter.principalStaked(weth.address)).to.equal(Utils.toWei("100"));
        expect(await weth.balanceOf(portfolioBase.address)).to.equal(expectedHarvest);

        await portfolioBase.setYieldStakeBps(WETHB, 5000);
        await aaveV4Adapter.rebalanceYield(WETHB);
        expect(await aaveV4Adapter.principalStaked(weth.address)).to.equal(Utils.toWei("50"));

        await portfolioBase.setYieldStakeBps(WETHB, 9000);
        await portfolioBase.pause();
        await aaveV4Adapter.rebalanceYield(WETHB);
        expect(await aaveV4Adapter.principalStaked(weth.address)).to.equal(Utils.toWei("50"));

        await portfolioBase.setYieldStakeBps(WETHB, 2000);
        await aaveV4Adapter.rebalanceYield(WETHB);
        expect(await aaveV4Adapter.principalStaked(weth.address)).to.equal(Utils.toWei("20"));
        await portfolioBase.unpause();

        // Simulate 2-wei downward drift and trigger shortfall withdrawal (85 ETHB > 80 idle -> 5 WETHB shortfall)
        const suppliedBeforeDrift = await aaveV4Adapter.getTotalUnderlying(weth.address);
        const driftSlotKey = await findUserSuppliedSlotKey(
            mockAaveV4Spoke.address,
            wethReserveId,
            aaveV4Adapter.address,
            suppliedBeforeDrift
        );
        await ethers.provider.send("hardhat_setStorageAt", [
            mockAaveV4Spoke.address,
            driftSlotKey,
            ethers.utils.hexZeroPad(suppliedBeforeDrift.sub(3).toHexString(), 32),
        ]);

        await f.withdrawTokenToDst(portfolioSub, trader1, ETHB, 18, "85", baseChain.chainListOrgId);
        const clampedPrincipal = await aaveV4Adapter.principalStaked(weth.address);
        const remainingSupplied = await aaveV4Adapter.getTotalUnderlying(weth.address);
        debugLog("11.2 After 85 ETHB shortfall withdraw -> clampedPrincipal:", fmt(clampedPrincipal), "| remainingSupplied:", fmt(remainingSupplied));
        expect(clampedPrincipal).to.equal(remainingSupplied);
        expect(await aaveV4Adapter.callStatic.hasStakedPrincipal()).to.be.true;

        await aaveV4Adapter.withdrawPrincipalToPortfolio(weth.address);
        expect(await aaveV4Adapter.principalStaked(weth.address)).to.equal(0);
        expect(await aaveV4Adapter.callStatic.hasStakedPrincipal()).to.be.false;
    });

    it("Should cover remaining setSupportedMarket and setSupportedToken branches", async () => {
        debugLog("\n=== [Coverage] AaveV4Adapter 100% Branch & Line Coverage ===");

        const unconfigured = await f.deployMockToken("UNCFG", 18);
        await expect(
            aaveV4Adapter.setSupportedMarket(unconfigured.address, mockAaveV4Spoke.address, 0, false)
        )
            .to.emit(aaveV4Adapter, "MarketUpdated")
            .withArgs(unconfigured.address, ethers.constants.AddressZero);
        debugLog("1.0 Verified setSupportedMarket(..., false) on already-disabled token");

        const MockAaveV4Hub = await ethers.getContractFactory("MockAaveV4Hub");
        const hub2 = await MockAaveV4Hub.deploy();
        await hub2.deployed();

        const MockAaveV4Spoke = await ethers.getContractFactory("MockAaveV4Spoke");
        const spoke2 = await MockAaveV4Spoke.deploy(hub2.address);
        await spoke2.deployed();

        const dummy = await f.deployMockToken("DUMMY", 18);
        await spoke2.initReserve(dummy.address);
        await spoke2.initReserve(unconfigured.address);
        const reserveIdOnSpoke2 = await spoke2.tokenToReserveId(unconfigured.address);
        debugLog("2.0 spoke2 reserveId for unconfigured:", reserveIdOnSpoke2.toString());

        await aaveV4Adapter.setDefaultSpoke(spoke2.address);
        await aaveV4Adapter.setSupportedMarket(unconfigured.address, spoke2.address, reserveIdOnSpoke2, true);
        debugLog("2.1 Seeded unconfigured on spoke2 with reserveId:", reserveIdOnSpoke2.toString());

        const dummyHex = ethers.utils.hexZeroPad(dummy.address.toLowerCase(), 32);
        const uncfgHex = ethers.utils.hexZeroPad(unconfigured.address.toLowerCase(), 32);
        for (let slot = 0; slot < 20; slot++) {
            const baseSlot = ethers.utils.keccak256(ethers.utils.hexZeroPad(ethers.utils.hexlify(slot), 32));
            const val = await ethers.provider.getStorageAt(spoke2.address, baseSlot);
            if (val.toLowerCase() === dummyHex) {
                await ethers.provider.send("hardhat_setStorageAt", [spoke2.address, baseSlot, uncfgHex]);
                debugLog("2.2 Patched spoke2 reserves[0].underlying at dynamic array slot:", slot);
                break;
            }
        }

        await expect(aaveV4Adapter.setSupportedToken(unconfigured.address, true))
            .to.emit(aaveV4Adapter, "MarketUpdated")
            .withArgs(unconfigured.address, spoke2.address);
        debugLog("2.3 Verified setSupportedToken migrated reserveId (1 -> 0) on same defaultSpoke");
    });

    it("Should decode canonical 7-field Aave V4 Reserve struct and ReserveFlags bitmasks", async () => {
        debugLog("\n=== [AaveV4 Test 13] Canonical 7-Field Reserve Struct & ReserveFlags Bitmasks ===");
        const PAUSED_MASK = 0x01;
        const FROZEN_MASK = 0x02;
        const BORROWABLE_MASK = 0x04;

        const res = await mockAaveV4Spoke.getReserve(wethReserveId);
        expect(res.underlying).to.equal(weth.address);
        expect(res.hub).to.equal(mockAaveV4Hub.address);
        expect(res.decimals).to.equal(18);
        expect(res.collateralRisk).to.equal(0);
        expect(res.dynamicConfigKey).to.equal(0);
        expect(res.flags).to.equal(BORROWABLE_MASK);
        debugLog("13.1 Initial WETHB reserve flags:", res.flags, "(borrowable only)");

        await mockAaveV4Spoke.setReserveStatus(wethReserveId, true, false);
        const pausedRes = await mockAaveV4Spoke.getReserve(wethReserveId);
        expect(pausedRes.flags & PAUSED_MASK).to.equal(PAUSED_MASK);
        expect(pausedRes.flags & FROZEN_MASK).to.equal(0);
        expect(pausedRes.flags & BORROWABLE_MASK).to.equal(BORROWABLE_MASK);
        expect(await aaveV4Adapter.getAvailableLiquidity(weth.address)).to.equal(0);

        await mockAaveV4Spoke.setReserveStatus(wethReserveId, false, true);
        const frozenRes = await mockAaveV4Spoke.getReserve(wethReserveId);
        expect(frozenRes.flags & PAUSED_MASK).to.equal(0);
        expect(frozenRes.flags & FROZEN_MASK).to.equal(FROZEN_MASK);
        expect(frozenRes.flags & BORROWABLE_MASK).to.equal(BORROWABLE_MASK);

        await mockAaveV4Spoke.setReserveStatus(wethReserveId, false, false);
        const restoredRes = await mockAaveV4Spoke.getReserve(wethReserveId);
        expect(restoredRes.flags).to.equal(BORROWABLE_MASK);
        debugLog("13.2 Verified paused/frozen bitmask transitions and restoration -> flags:", restoredRes.flags);
    });

    it("Should exercise AaveV4Logic.withdraw max-share fallback (line 147) and unharvested-yield guard", async () => {
        debugLog("\n=== [AaveV4 Test 14] AaveV4Logic.withdraw type(uint256).max Fallback & Guard ===");

        await f.depositNative(portfolioBase, trader1, "100");
        await aaveV4Adapter.rebalanceYield(WETHB);
        expect(await aaveV4Adapter.principalStaked(weth.address)).to.equal(Utils.toWei("80"));

        // Enable finite-withdraw revert on Spoke to simulate share-burn ceil rounding on exact redemption
        await (mockAaveV4Spoke as any).setRevertFiniteWithdraw(wethReserveId, true);

        // 1) False arm of `available <= _principalStaked + 1`: when unharvested yield > 1 wei exists,
        //    burning type(uint256).max would sweep unharvested yield into PortfolioMain, so it must re-revert
        await accrueAaveV4Yield(weth, aaveV4Adapter.address, BigNumber.from(5));
        await expect(aaveV4Adapter.withdrawPrincipalToPortfolio(weth.address)).to.be.revertedWith(
            "MockAaveV4Spoke: share burn ceil rounding"
        );

        // Harvest yield normally first (disable hook for harvest, then re-enable with 1-wei cushion left)
        await (mockAaveV4Spoke as any).setRevertFiniteWithdraw(wethReserveId, false);
        await aaveV4Adapter.harvestYield(WETHB);
        // Now `available == principalStaked + 1` (80 ETH + 1 wei) and `_allowMaxFallback == true`
        await (mockAaveV4Spoke as any).setRevertFiniteWithdraw(wethReserveId, true);

        // 2a) False arm of `getAvailableLiquidity(_spoke, _reserveId) >= available`:
        //     When Hub liquidity < available while `available == principalStaked + 1`, skips type(uint256).max retry and re-reverts
        const wethAssetId = await mockAaveV4Hub.tokenToAssetId(weth.address);
        await mockAaveV4Hub.setLiquidityOverride(wethAssetId, true, Utils.toWei("1"));
        await expect(aaveV4Adapter.withdrawPrincipalToPortfolio(weth.address)).to.be.revertedWith(
            "MockAaveV4Spoke: share burn ceil rounding"
        );
        await mockAaveV4Hub.setLiquidityOverride(wethAssetId, false, 0);

        // 2b) True arm of `_allowMaxFallback && available <= _principalStaked + 1 && getAvailableLiquidity >= available`:
        //     Finite spoke.withdraw reverts -> retries with `type(uint256).max` and unwinds cleanly!
        await aaveV4Adapter.withdrawPrincipalToPortfolio(weth.address);
        expect(await aaveV4Adapter.principalStaked(weth.address)).to.equal(0);
        expect(await aaveV4Adapter.getTotalUnderlying(weth.address)).to.equal(0);

        await (mockAaveV4Spoke as any).setRevertFiniteWithdraw(wethReserveId, false);
        // Sweep the 1-wei harvest cushion that returned with max-share burn into bridgeFeeCollected or collect fees
        await portfolioBase.collectBridgeFees([WETHB]);
        // Reconcile the 1-wei extra idle returned from the 1-wei cushion by funding/collecting or withdrawing
        // (pmUserIdle is 100 ETH + 1 wei >= 100 ETH Subnet total, which satisfies global solvency invariants!)
    });
});
