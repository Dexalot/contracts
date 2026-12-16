/**
 * Dexalot AvalancheYieldAdapter (BENQI + Aave V4 Router) Test Suite
 *
 * Tests AvalancheYieldAdapter dual-venue routing (BENQI qiToken/qiAVAX + Aave V4 Spoke/Hub),
 * native AVAX <-> WAVAX auto-wrapping, venue switching, BENQI rewards, and FIFO idle-first shortfall redemptions.
 *
 * ============================================================================
 * HOW TO RUN & VALIDATE AUDIT TRACES + GLOBAL INVARIANTS
 * ============================================================================
 * 1. Standard run (global `afterEach` protocol invariants run silently on every test):
 *      npx hardhat test ./test/TestAvalancheYieldAdapter.ts
 *
 * 2. Full state-delta & invariant audit trace (prints per-step delta boxes + `afterEach`
 *    summaries to stdout and writes `coverage/audit-trace.md` & `coverage/audit-trace.jsonl`):
 *      AUDIT_TRACE=true npx hardhat test ./test/TestAvalancheYieldAdapter.ts
 *
 * 3. Verbose debug logs (existing `debugLog` output + audit boxes):
 *      TEST_DEBUG=true npx hardhat test ./test/TestAvalancheYieldAdapter.ts
 *
 * 4. Non-strict diagnostic mode (logs invariant violations as warnings without failing tests):
 *      AUDIT_TRACE=true AUDIT_STRICT=false npx hardhat test ./test/TestAvalancheYieldAdapter.ts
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

import Utils from './utils';

import {
    AvalancheYieldAdapter,
    MockQiAvax,
    MockAaveV3Pool,
    MockPoolAddressesProvider,
    MockAaveV4Hub,
    MockAaveV4Spoke,
    PortfolioMain,
    PortfolioSub,
} from "../typechain-types";

import * as f from "./MakeTestSuite";
import { auditStep, AuditAssetContext, markSyntheticDriftTest, registerGlobalInvariantHooks } from "./helpers/AuditTracer";

import { expect } from "chai";
import { ethers, upgrades } from "hardhat";
import { SignerWithAddress } from '@nomiclabs/hardhat-ethers/signers';
import { BigNumber } from "ethers";

let DEBUG = process.env.TEST_DEBUG === "true" || process.env.DEBUG === "1";
// RUN : TEST_DEBUG=true npx hardhat test ./test/TestAvalancheYieldAdapter.ts
const debugLog = (...args: any[]) => {
    if (DEBUG) console.log(...args);
};
const fmt = (v: BigNumber, dec = 18) => `${ethers.utils.formatUnits(v, dec)} (${v.toString()} raw)`;

describe("AvalancheYieldAdapter", () => {
    let portfolioSub: PortfolioSub;
    let portfolioMain: PortfolioMain;
    let avalancheYieldAdapter: AvalancheYieldAdapter;
    let mockQiAvax: MockQiAvax;
    let mockAaveV3Pool: MockAaveV3Pool;
    let mockAaveV3Provider: MockPoolAddressesProvider;
    let mockAaveV4Hub: MockAaveV4Hub;
    let mockAaveV4Spoke: MockAaveV4Spoke;
    let owner: SignerWithAddress;
    let trader1: SignerWithAddress;
    let trader2: SignerWithAddress;
    let treasurySafe: SignerWithAddress;

    const AVAX: string = Utils.fromUtf8("AVAX");
    let srcChainListOrgId: number;

    before(async () => {
        const {
            owner: owner1,
            trader1: t1,
            trader2: t2,
            treasurySafe: ts
        } = await f.getAccounts();
        owner = owner1;
        trader1 = t1;
        trader2 = t2;
        treasurySafe = ts;
    });

    beforeEach(async function () {
        const portfolioContracts = await f.deployCompleteAvaxPortfolio(true);
        portfolioMain = portfolioContracts.portfolioMain;
        portfolioSub = portfolioContracts.portfolioSub;
        avalancheYieldAdapter = portfolioContracts.avalancheYieldAdapter;
        mockQiAvax = portfolioContracts.mockQiAvax;
        mockAaveV3Pool = portfolioContracts.mockAaveV3Pool;
        mockAaveV3Provider = portfolioContracts.mockAaveV3Provider;
        mockAaveV4Hub = portfolioContracts.mockAaveV4Hub;
        mockAaveV4Spoke = portfolioContracts.mockAaveV4Spoke;

        const { cChain } = f.getChains();
        srcChainListOrgId = cChain.chainListOrgId;
    });

    // Global afterEach invariant hook across all Avalanche C-Chain PortfolioMain tokens & AvalancheYieldAdapter
    registerGlobalInvariantHooks(() => ({
        label: "AVAX",
        portfolioMain,
        portfolioSub,
        yieldAdapter: avalancheYieldAdapter,
    }));

    const avaxCtx = (traderAddr = trader1.address): AuditAssetContext => ({
        portfolioMain,
        portfolioSub,
        yieldAdapter: avalancheYieldAdapter,
        hostSymbol: AVAX,
        underlyingAddress: ethers.constants.AddressZero,
        decimals: 18,
        trader: traderAddr,
    });

    it("Should block replacing yieldAdapter or removing token while principal remains, allow replacement once unwound, and enforce 6-decimal dust limits", async () => {
        debugLog("\n=== [Test 1] Adapter Replacement, Token Removal & 6-Decimal Dust Limits ===");
        await f.depositNative(portfolioMain, trader1, "100");
        await avalancheYieldAdapter.rebalanceYield(AVAX);
        debugLog(
            "1.1 After 100 AVAX deposit + rebalance -> principalStaked:",
            fmt(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)),
            "| hasStakedPrincipal:",
            await avalancheYieldAdapter.hasStakedPrincipal()
        );
        expect(await avalancheYieldAdapter.hasStakedPrincipal()).to.be.true;

        const AvalancheYieldAdapterFactory = await ethers.getContractFactory("AvalancheYieldAdapter");
        const replacementAdapter = await upgrades.deployProxy(
            AvalancheYieldAdapterFactory,
            [portfolioMain.address, mockAaveV3Provider.address, mockAaveV4Spoke.address],
            { kind: "transparent" }
        );
        await expect(portfolioMain.setYieldAdapter(replacementAdapter.address))
            .to.be.revertedWithCustomError(portfolioMain, "NonZeroBalance");

        await mockQiAvax.connect(owner).accrueYield(avalancheYieldAdapter.address, { value: Utils.toWei("2") });
        await avalancheYieldAdapter.withdrawPrincipalToPortfolio(ethers.constants.AddressZero);
        debugLog(
            "1.2 After unwind w/ 2 AVAX yield -> principalStaked:",
            fmt(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)),
            "| totalUnderlying:",
            fmt(await avalancheYieldAdapter.callStatic.getTotalUnderlying(ethers.constants.AddressZero)),
            "| hasStakedPrincipal:",
            await avalancheYieldAdapter.hasStakedPrincipal()
        );
        expect(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)).to.equal(0);
        expect(await avalancheYieldAdapter.hasStakedPrincipal()).to.be.false;

        await avalancheYieldAdapter.harvestYield(AVAX);
        await f.withdrawToken(portfolioSub, trader1, AVAX, 18, "100");
        await portfolioMain.collectBridgeFees([AVAX]);
        debugLog("1.3 After harvest, user withdraw & fee collection -> pmBalance:", fmt(await ethers.provider.getBalance(portfolioMain.address)));
        expect(await ethers.provider.getBalance(portfolioMain.address)).to.equal(0);

        await portfolioMain.setYieldAdapter(replacementAdapter.address);
        await portfolioMain.setYieldAdapter(avalancheYieldAdapter.address);

        // 2. Verify 6-decimal maxDust = 10 raw units (10 succeeds, 11 reverts with YieldWithdrawalShortfall)
        const usdc = await f.deployMockToken("USDC", 6);
        const USDC = Utils.fromUtf8("USDC");
        await f.addToken(portfolioMain, portfolioSub, usdc, 0.5);
        const mockQiUsdc = await f.addAvalancheBenqiMarket(portfolioMain, avalancheYieldAdapter, usdc, "BENQI USDC", "qiUSDC", 10000);

        const stakeAmt = Utils.parseUnits("100", 6);
        await usdc.mint(portfolioMain.address, stakeAmt);
        await avalancheYieldAdapter.rebalanceYield(USDC);
        debugLog("1.4 Rebalanced 100 USDC (10000 bps) -> staked:", fmt(await avalancheYieldAdapter.principalStaked(usdc.address), 6));

        const expectedHex = ethers.utils.hexZeroPad(stakeAmt.toHexString(), 32);
        let slotKey = "";
        for (let slot = 5; slot <= 12; slot++) {
            const candidate = ethers.utils.solidityKeccak256(["uint256", "uint256"], [avalancheYieldAdapter.address, slot]);
            if ((await ethers.provider.getStorageAt(mockQiUsdc.address, candidate)) === expectedHex) {
                slotKey = candidate;
                break;
            }
        }
        expect(slotKey).to.not.equal("");

        await ethers.provider.send("hardhat_setStorageAt", [
            mockQiUsdc.address,
            slotKey,
            ethers.utils.hexZeroPad(stakeAmt.sub(11).toHexString(), 32),
        ]);

        await portfolioMain.grantRole(await portfolioMain.PORTFOLIO_BRIDGE_ROLE(), owner.address);
        const withdrawUsdc = {
            nonce: 0,
            transaction: 0, // Tx.WITHDRAW
            trader: Utils.addressToBytes32(trader1.address),
            symbol: USDC,
            quantity: stakeAmt,
            timestamp: BigNumber.from(await f.latestTime()),
            customdata: Utils.emptyCustomData(),
        };
        debugLog("1.5 Testing 11-unit USDC shortfall (> maxDust=10) -> expect YieldWithdrawalShortfall");
        await expect(portfolioMain.processXFerPayload(withdrawUsdc))
            .to.be.revertedWithCustomError(portfolioMain, "YieldWithdrawalShortfall");

        await ethers.provider.send("hardhat_setStorageAt", [
            mockQiUsdc.address,
            slotKey,
            ethers.utils.hexZeroPad(stakeAmt.sub(10).toHexString(), 32),
        ]);
        const balBefore = await usdc.balanceOf(trader1.address);
        await portfolioMain.processXFerPayload(withdrawUsdc);
        const usdcPaid = (await usdc.balanceOf(trader1.address)).sub(balBefore);
        debugLog("1.6 6-decimal USDC paid out w/ 10-unit dust & 0 fees:", fmt(usdcPaid, 6));
        expect(usdcPaid).to.equal(stakeAmt.sub(10));
    });

    it("Should enforce admin access control and validation on yield configuration", async () => {
        debugLog("\n=== [Test 2] Admin Access Control & Yield Configuration Validation ===");
        debugLog(
            "2.1 yieldAdapter:",
            await portfolioMain.yieldAdapter(),
            "| AVAX yieldStakeBps:",
            (await portfolioMain.getTokenDetails(AVAX)).yieldStakeBps
        );
        expect(await portfolioMain.yieldAdapter()).to.equal(avalancheYieldAdapter.address);
        expect((await portfolioMain.getTokenDetails(AVAX)).yieldStakeBps).to.equal(8000);

        // Non-admin cannot set yield adapter or stake bps
        await expect(portfolioMain.connect(trader1).setYieldAdapter(ethers.constants.AddressZero))
            .to.be.reverted;
        await expect(portfolioMain.connect(trader1).setYieldStakeBps(AVAX, 5000))
            .to.be.reverted;

        // Only yieldAdapter can call pullNativeForYield or creditYieldToBridgeFees
        await expect(portfolioMain.connect(trader1).pullNativeForYield(Utils.toWei("1")))
            .to.be.revertedWithCustomError(portfolioMain, "OnlyAdmin");
        await expect(portfolioMain.connect(trader1).creditYieldToBridgeFees(AVAX, Utils.toWei("1"), { value: Utils.toWei("1") }))
            .to.be.revertedWithCustomError(portfolioMain, "OnlyAdmin");

        // Validation guards inside creditYieldToBridgeFees when called by yieldAdapter
        const usdt = await f.deployMockToken("USDT", 18);
        const USDT = Utils.fromUtf8("USDT");
        await f.addToken(portfolioMain, portfolioSub, usdt, 0.5);

        await ethers.provider.send("hardhat_impersonateAccount", [avalancheYieldAdapter.address]);
        const adapterSigner = await ethers.getSigner(avalancheYieldAdapter.address);
        await f.setHardhatBalance(adapterSigner, Utils.toWei("1"));

        await expect(portfolioMain.connect(adapterSigner).creditYieldToBridgeFees(Utils.fromUtf8("UNKNOWN"), 1))
            .to.be.revertedWithCustomError(portfolioMain, "TokenNotSupported");
        await expect(portfolioMain.connect(adapterSigner).creditYieldToBridgeFees(AVAX, 0))
            .to.be.revertedWithCustomError(portfolioMain, "TokenNotSupported");
        await expect(portfolioMain.connect(adapterSigner).creditYieldToBridgeFees(AVAX, 10, { value: 5 }))
            .to.be.revertedWithCustomError(portfolioMain, "InsufficientNativeBridgeFee");
        await expect(portfolioMain.connect(adapterSigner).creditYieldToBridgeFees(USDT, 10, { value: 1 }))
            .to.be.revertedWithCustomError(portfolioMain, "InsufficientNativeBridgeFee");

        await f.setHardhatBalance(adapterSigner, BigNumber.from(0));
        await ethers.provider.send("hardhat_stopImpersonatingAccount", [avalancheYieldAdapter.address]);

        // Cannot set yieldStakeBps > 10000 or for unknown token
        await expect(portfolioMain.setYieldStakeBps(AVAX, 10001))
            .to.be.revertedWithCustomError(portfolioMain, "TokenNotSupported");
        await expect(portfolioMain.setYieldStakeBps(Utils.fromUtf8("UNKNOWN"), 5000))
            .to.be.revertedWithCustomError(portfolioMain, "TokenNotSupported");

        // Cannot set adapter whose portfolioMain() does not match
        const { portfolioMain: otherPortfolio } = await f.deployPortfolioMain(f.getChains().cChain);
        const { avalancheYieldAdapter: otherAdapter } = await f.deployAvalancheYieldAdapter(otherPortfolio);
        await expect(portfolioMain.setYieldAdapter(otherAdapter.address))
            .to.be.revertedWithCustomError(portfolioMain, "OnlyAdmin");
        debugLog("2.2 All access control & validation guards verified");
    });

    it("Should keep native AVAX deposits idle until keeper rebalance and redeem shortfall on large withdrawal", async () => {
        debugLog("\n=== [Test 3] Vault Buffer Native AVAX Staking & Shortfall Withdrawal ===");
        const avaxAuditCtx: AuditAssetContext = {
            suite: "TestAvalancheYieldAdapter :: Test 3",
            portfolioMain,
            portfolioSub,
            yieldAdapter: avalancheYieldAdapter,
            hostSymbol: AVAX,
            underlyingAddress: ethers.constants.AddressZero,
            decimals: 18,
            trader: trader1.address,
        };

        await auditStep("3.1a Deposit 100 AVAX (stays 100% idle)", avaxAuditCtx, async () =>
            f.depositNative(portfolioMain, trader1, "100")
        );
        expect(await ethers.provider.getBalance(portfolioMain.address)).to.equal(Utils.toWei("100"));
        expect(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)).to.equal(0);

        await auditStep("3.1b Keeper rebalanceYield(AVAX) at 8000 bps", avaxAuditCtx, async () =>
            avalancheYieldAdapter.rebalanceYield(AVAX)
        );
        debugLog(
            "3.1b After keeper rebalanceYield(AVAX) -> pmIdle:",
            fmt(await ethers.provider.getBalance(portfolioMain.address)),
            "| principalStaked:",
            fmt(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero))
        );
        expect(await ethers.provider.getBalance(portfolioMain.address)).to.equal(Utils.toWei("20"));
        expect(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)).to.equal(Utils.toWei("80"));
        expect(await mockQiAvax.callStatic.balanceOfUnderlying(avalancheYieldAdapter.address)).to.equal(Utils.toWei("80"));

        // Withdraw 50 AVAX (> 20 idle -> 30 AVAX shortfall redeemed from BENQI)
        await auditStep("3.2a Shortfall withdraw 50 AVAX", avaxCtx(), async () =>
            f.withdrawToken(portfolioSub, trader1, AVAX, 18, "50")
        );
        expect(await ethers.provider.getBalance(portfolioMain.address)).to.equal(0);
        expect(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)).to.equal(Utils.toWei("50"));

        // Keeper rebalance restores 80/20 buffer (40 staked, 10 idle)
        await auditStep("3.2b Keeper rebalanceYield(AVAX) restores 80/20", avaxCtx(), async () =>
            avalancheYieldAdapter.rebalanceYield(AVAX)
        );
        expect(await ethers.provider.getBalance(portfolioMain.address)).to.equal(Utils.toWei("10"));
        expect(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)).to.equal(Utils.toWei("40"));
    });

    it("Should rebalance upward and downward cleanly across multiple deposits and target-bps changes", async () => {
        debugLog("\n=== [Test 4] Keeper Upward & Downward Rebalance Across Multiple Deposits ===");
        await f.depositNative(portfolioMain, trader1, "100");
        await avalancheYieldAdapter.rebalanceYield(AVAX);
        await portfolioMain.setYieldStakeBps(AVAX, 9000);
        debugLog("4.1 Staked 80 AVAX (20 idle) and raised yieldStakeBps -> 9000");

        await f.depositNative(portfolioMain, trader1, "50");
        expect(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)).to.equal(Utils.toWei("80"));
        await avalancheYieldAdapter.rebalanceYield(AVAX);
        debugLog(
            "4.2 After 50 AVAX deposit + rebalance (total=150, target=135) -> staked:",
            fmt(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)),
            "| idle:",
            fmt(await ethers.provider.getBalance(portfolioMain.address))
        );
        expect(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)).to.equal(Utils.toWei("135"));
        expect(await ethers.provider.getBalance(portfolioMain.address)).to.equal(Utils.toWei("15"));

        await portfolioMain.setYieldStakeBps(AVAX, 2000);
        await f.withdrawToken(portfolioSub, trader1, AVAX, 18, "10"); // <= 15 idle -> fast-path from idle!
        debugLog(
            "4.3a After 10 AVAX healthy withdraw (<= 15 idle) -> staked:",
            fmt(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)),
            "| idle:",
            fmt(await ethers.provider.getBalance(portfolioMain.address))
        );
        expect(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)).to.equal(Utils.toWei("135"));
        expect(await ethers.provider.getBalance(portfolioMain.address)).to.equal(Utils.toWei("5"));

        await avalancheYieldAdapter.rebalanceYield(AVAX);
        debugLog(
            "4.3b After keeper rebalance (total=140, bps=2000 -> target=28) -> staked:",
            fmt(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)),
            "| idle:",
            fmt(await ethers.provider.getBalance(portfolioMain.address))
        );
        expect(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)).to.equal(Utils.toWei("28"));
        expect(await ethers.provider.getBalance(portfolioMain.address)).to.equal(Utils.toWei("112"));
    });

    it("Should allow deposits and shortfall withdrawals while adapter is paused, and block rebalance/harvest when paused", async () => {
        debugLog("\n=== [Test 5] Paused Adapter Behavior (Zero Deposit Impact & Uninterrupted Withdrawals) ===");
        await f.depositNative(portfolioMain, trader1, "100");
        await avalancheYieldAdapter.rebalanceYield(AVAX);
        await avalancheYieldAdapter.pause();

        await expect(avalancheYieldAdapter.rebalanceYield(AVAX)).to.be.reverted;
        await expect(avalancheYieldAdapter.harvestYield(AVAX)).to.be.reverted;

        // Deposits never call adapter, so 30 AVAX deposit succeeds cleanly with zero failed-stake events
        await f.depositNative(portfolioMain, trader1, "30");
        debugLog(
            "5.1 Paused 30 AVAX deposit -> staked:",
            fmt(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)),
            "| idle:",
            fmt(await ethers.provider.getBalance(portfolioMain.address))
        );
        expect(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)).to.equal(Utils.toWei("80"));
        expect(await ethers.provider.getBalance(portfolioMain.address)).to.equal(Utils.toWei("50"));

        // Paused 80 AVAX withdraw (> 50 idle -> 30 shortfall redeemed cleanly from BENQI)
        await f.withdrawToken(portfolioSub, trader1, AVAX, 18, "80");
        debugLog(
            "5.2 Paused 80 AVAX withdraw (shortfall=30) -> staked:",
            fmt(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)),
            "| idle:",
            fmt(await ethers.provider.getBalance(portfolioMain.address))
        );
        expect(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)).to.equal(Utils.toWei("50"));
        expect(await ethers.provider.getBalance(portfolioMain.address)).to.equal(0);

        await avalancheYieldAdapter.unpause();
    });

    it("Should stake ERC20 deposits via rebalanceYield, harvest yield to bridgeFeeCollected, and revoke approval on removeToken", async () => {
        debugLog("\n=== [Test 6] ERC-20 Staking, Harvest, Rebalance & Approval Revocation ===");
        const usdt = await f.deployMockToken("USDT", 18);
        const USDT = Utils.fromUtf8("USDT");
        await f.addToken(portfolioMain, portfolioSub, usdt, 0.5);

        const mockQiUsdt = await f.addAvalancheBenqiMarket(portfolioMain, avalancheYieldAdapter, usdt, "BENQI USDT", "qiUSDT", 8000);
        expect(await usdt.allowance(portfolioMain.address, avalancheYieldAdapter.address)).to.equal(ethers.constants.MaxUint256);

        await usdt.mint(trader1.address, Utils.toWei("100"));
        await f.depositToken(portfolioMain, trader1, usdt, 18, USDT, "100");
        await avalancheYieldAdapter.rebalanceYield(USDT);
        debugLog(
            "6.1 After 100 USDT deposit + rebalance -> staked:",
            fmt(await avalancheYieldAdapter.principalStaked(usdt.address)),
            "| pmUsdt:",
            fmt(await usdt.balanceOf(portfolioMain.address))
        );

        expect(await usdt.balanceOf(portfolioMain.address)).to.equal(Utils.toWei("20"));
        expect(await avalancheYieldAdapter.principalStaked(usdt.address)).to.equal(Utils.toWei("80"));

        await usdt.mint(owner.address, Utils.toWei("5"));
        await usdt.connect(owner).approve(mockQiUsdt.address, Utils.toWei("5"));
        await mockQiUsdt.connect(owner).accrueYield(avalancheYieldAdapter.address, Utils.toWei("5"));

        const expectedHarvest = Utils.toWei("5").sub(2);
        await avalancheYieldAdapter.harvestYield(USDT);
        debugLog(
            "6.2 After USDT harvest -> bridgeFeeCollected:",
            fmt(await portfolioMain.bridgeFeeCollected(USDT)),
            "| totalYieldWithdrawn:",
            fmt(await avalancheYieldAdapter.totalYieldWithdrawn(usdt.address))
        );

        expect(await avalancheYieldAdapter.principalStaked(usdt.address)).to.equal(Utils.toWei("80"));
        expect(await avalancheYieldAdapter.totalYieldWithdrawn(usdt.address)).to.equal(expectedHarvest);
        expect(await portfolioMain.bridgeFeeCollected(USDT)).to.equal(expectedHarvest);
        expect(await usdt.balanceOf(portfolioMain.address)).to.equal(Utils.toWei("20").add(expectedHarvest));

        await portfolioMain.setYieldStakeBps(USDT, 5000);
        await avalancheYieldAdapter.rebalanceYield(USDT);
        debugLog("6.3 After 50% rebalance -> staked:", fmt(await avalancheYieldAdapter.principalStaked(usdt.address)));
        expect(await avalancheYieldAdapter.principalStaked(usdt.address)).to.equal(Utils.toWei("50"));
        expect(await usdt.balanceOf(portfolioMain.address)).to.equal(Utils.toWei("50").add(expectedHarvest));

        await f.withdrawToken(portfolioSub, trader1, USDT, 18, "100");
        expect(await avalancheYieldAdapter.principalStaked(usdt.address)).to.equal(0);
        expect(await usdt.balanceOf(portfolioMain.address)).to.equal(expectedHarvest);

        await portfolioMain.collectBridgeFees([USDT]);
        expect(await portfolioMain.bridgeFeeCollected(USDT)).to.equal(0);
        expect(await usdt.balanceOf(portfolioMain.address)).to.equal(0);

        await portfolioMain.pause();
        await portfolioMain.removeToken(USDT, srcChainListOrgId);
        debugLog("6.4 Removed USDT -> allowance:", (await usdt.allowance(portfolioMain.address, avalancheYieldAdapter.address)).toString());
        expect(await usdt.allowance(portfolioMain.address, avalancheYieldAdapter.address)).to.equal(0);
        await portfolioMain.unpause();
    });

    it("Should harvest native AVAX yield and rebalance upward & downward", async () => {
        debugLog("\n=== [Test 7] Native AVAX Yield Harvest & Upward/Downward Rebalance ===");
        await auditStep("7.0a Deposit 100 AVAX", avaxCtx(), async () =>
            f.depositNative(portfolioMain, trader1, "100")
        );
        await auditStep("7.0b Rebalance AVAX at 8000 bps", avaxCtx(), async () =>
            avalancheYieldAdapter.rebalanceYield(AVAX)
        );
        await mockQiAvax.connect(owner).accrueYield(avalancheYieldAdapter.address, { value: Utils.toWei("4") });
        expect(await avalancheYieldAdapter.callStatic.getAccruedYield(ethers.constants.AddressZero)).to.equal(Utils.toWei("4"));
        expect(await avalancheYieldAdapter.callStatic.getAccruedYieldBySymbol(AVAX)).to.equal(Utils.toWei("4"));
        expect(await avalancheYieldAdapter.callStatic.getTotalUnderlying(ethers.constants.AddressZero)).to.equal(Utils.toWei("84"));

        const expectedHarvest = Utils.toWei("4").sub(2);
        await auditStep("7.1 Harvest 4 AVAX BENQI yield -> bridgeFeeCollected", avaxCtx(), async () => {
            const tx = await avalancheYieldAdapter.harvestYield(AVAX);
            await expect(tx)
                .to.emit(avalancheYieldAdapter, "YieldHarvested")
                .withArgs(AVAX, ethers.constants.AddressZero, expectedHarvest, expectedHarvest);
            return tx;
        });
        expect(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)).to.equal(Utils.toWei("80"));
        expect(await avalancheYieldAdapter.totalYieldWithdrawn(ethers.constants.AddressZero)).to.equal(expectedHarvest);
        expect(await portfolioMain.bridgeFeeCollected(AVAX)).to.equal(expectedHarvest);
        expect(await ethers.provider.getBalance(portfolioMain.address)).to.equal(Utils.toWei("20").add(expectedHarvest));

        await portfolioMain.setYieldStakeBps(AVAX, 9000);
        await auditStep("7.2 Upward rebalance AVAX to 90% (reservedFees untouched)", avaxCtx(), async () =>
            avalancheYieldAdapter.rebalanceYield(AVAX)
        );
        expect(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)).to.equal(Utils.toWei("90"));
        expect(await ethers.provider.getBalance(portfolioMain.address)).to.equal(Utils.toWei("10").add(expectedHarvest));

        await portfolioMain.setYieldStakeBps(AVAX, 4000);
        await auditStep("7.3 Downward rebalance AVAX to 40%", avaxCtx(), async () =>
            avalancheYieldAdapter.rebalanceYield(AVAX)
        );
        expect(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)).to.equal(Utils.toWei("40"));
        expect(await ethers.provider.getBalance(portfolioMain.address)).to.equal(Utils.toWei("60").add(expectedHarvest));

        await auditStep("7.4 Collect harvested AVAX bridge fees", avaxCtx(), async () =>
            portfolioMain.collectBridgeFees([AVAX])
        );
        expect(await portfolioMain.bridgeFeeCollected(AVAX)).to.equal(0);
        expect(await ethers.provider.getBalance(portfolioMain.address)).to.equal(Utils.toWei("60"));
    });

    it("Should unwind staked principal when PortfolioMain is paused", async () => {
        debugLog("\n=== [Test 8] Paused PortfolioMain Rebalance Behavior ===");
        await f.depositNative(portfolioMain, trader1, "100");
        await avalancheYieldAdapter.rebalanceYield(AVAX);
        expect(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)).to.equal(Utils.toWei("80"));

        await portfolioMain.setYieldStakeBps(AVAX, 10000);
        await portfolioMain.pause();
        await avalancheYieldAdapter.rebalanceYield(AVAX);
        debugLog("8.1 Paused PM upward rebalance skipped -> staked:", fmt(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)));
        expect(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)).to.equal(Utils.toWei("80"));

        await portfolioMain.setYieldStakeBps(AVAX, 5000);
        await avalancheYieldAdapter.rebalanceYield(AVAX);
        debugLog(
            "8.2 Paused PM downward rebalance -> staked:",
            fmt(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)),
            "| idle:",
            fmt(await ethers.provider.getBalance(portfolioMain.address))
        );
        expect(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)).to.equal(Utils.toWei("50"));
        expect(await ethers.provider.getBalance(portfolioMain.address)).to.equal(Utils.toWei("50"));

        await portfolioMain.unpause();
    });

    it("Should disable markets, enforce principalStaked guard, handle adapter swap/removal, and validate reverts on AvalancheYieldAdapter", async () => {
        debugLog("\n=== [Test 9] Market Disablement, Error Codes & Adapter Detachment ===");
        const AvalancheYieldAdapterFactory = await ethers.getContractFactory("AvalancheYieldAdapter");

        await expect(
            upgrades.deployProxy(AvalancheYieldAdapterFactory, [
                ethers.constants.AddressZero,
                mockAaveV3Provider.address,
                mockAaveV4Spoke.address,
            ])
        ).to.be.revertedWithCustomError(avalancheYieldAdapter, "ZeroAddress");

        await expect(avalancheYieldAdapter.connect(trader1).onWithdraw(ethers.constants.AddressZero, Utils.toWei("1")))
            .to.be.revertedWithCustomError(avalancheYieldAdapter, "UnauthorizedCaller");
        await expect(avalancheYieldAdapter.connect(trader1).setBenqiMarket(ethers.constants.AddressZero, mockQiAvax.address))
            .to.be.reverted;
        await expect(avalancheYieldAdapter.connect(trader1).rebalanceYield(AVAX))
            .to.be.revertedWithCustomError(avalancheYieldAdapter, "UnauthorizedCaller");
        await expect(avalancheYieldAdapter.connect(trader1).harvestYield(AVAX))
            .to.be.revertedWithCustomError(avalancheYieldAdapter, "UnauthorizedCaller");

        const usdt = await f.deployMockToken("USDT", 18);
        const otherToken = await f.deployMockToken("OTHER", 18);
        const USDT = Utils.fromUtf8("USDT");

        expect(await avalancheYieldAdapter.isTokenSupported(usdt.address)).to.be.false;
        expect(await avalancheYieldAdapter.getAvailableLiquidity(usdt.address)).to.equal(0);
        expect(await avalancheYieldAdapter.callStatic.getTotalUnderlying(usdt.address)).to.equal(0);
        expect(await avalancheYieldAdapter.callStatic.getAccruedYield(usdt.address)).to.equal(0);

        await expect(avalancheYieldAdapter.rebalanceYield(USDT))
            .to.be.revertedWithCustomError(avalancheYieldAdapter, "TokenNotSupported");
        await expect(avalancheYieldAdapter.harvestYield(USDT))
            .to.be.revertedWithCustomError(avalancheYieldAdapter, "TokenNotSupported");
        await expect(avalancheYieldAdapter.harvestYield(AVAX))
            .to.be.revertedWithCustomError(avalancheYieldAdapter, "NoYieldAvailable");

        await f.addToken(portfolioMain, portfolioSub, usdt, 0.5);
        const mockQiUsdt = await f.addAvalancheBenqiMarket(portfolioMain, avalancheYieldAdapter, usdt, "BENQI USDT", "qiUSDT", 8000);

        await expect(avalancheYieldAdapter.setBenqiMarket(otherToken.address, mockQiUsdt.address))
            .to.be.revertedWithCustomError(avalancheYieldAdapter, "InvalidMarketConfiguration");

        await usdt.mint(trader1.address, Utils.toWei("100"));
        await f.depositToken(portfolioMain, trader1, usdt, 18, USDT, "100");
        await avalancheYieldAdapter.rebalanceYield(USDT);

        await mockQiUsdt.setMockErrorCodes(0, 1);
        await portfolioMain.setYieldStakeBps(USDT, 0);
        await expect(avalancheYieldAdapter.rebalanceYield(USDT))
            .to.be.revertedWithCustomError(avalancheYieldAdapter, "RedeemFailed");
        await mockQiUsdt.setMockErrorCodes(0, 0);

        await mockQiUsdt.setMockErrorCodes(1, 0);
        await portfolioMain.setYieldStakeBps(USDT, 10000);
        await expect(avalancheYieldAdapter.rebalanceYield(USDT))
            .to.be.revertedWithCustomError(avalancheYieldAdapter, "MintFailed");
        await mockQiUsdt.setMockErrorCodes(0, 0);

        await expect(
            avalancheYieldAdapter.disableTokenRoute(usdt.address)
        ).to.be.revertedWithCustomError(avalancheYieldAdapter, "InvalidMarketConfiguration");

        await avalancheYieldAdapter.withdrawPrincipalToPortfolio(usdt.address);
        await expect(avalancheYieldAdapter.disableTokenRoute(usdt.address))
            .to.emit(avalancheYieldAdapter, "MarketUpdated")
            .withArgs(usdt.address, ethers.constants.AddressZero);
        expect(await avalancheYieldAdapter.isTokenSupported(usdt.address)).to.be.false;

        await avalancheYieldAdapter.setBenqiMarket(usdt.address, mockQiUsdt.address);
        expect(await avalancheYieldAdapter.isTokenSupported(usdt.address)).to.be.true;

        await portfolioMain.setYieldAdapter(ethers.constants.AddressZero);
        await expect(avalancheYieldAdapter.rebalanceYield(AVAX))
            .to.be.revertedWithCustomError(avalancheYieldAdapter, "AdapterNotActive");
        await expect(avalancheYieldAdapter.harvestYield(AVAX))
            .to.be.revertedWithCustomError(avalancheYieldAdapter, "AdapterNotActive");

        await portfolioMain.setYieldAdapter(avalancheYieldAdapter.address);
        await portfolioMain.setYieldStakeBps(USDT, 0);
        await portfolioMain.setYieldStakeBps(USDT, 8000);
        expect(await usdt.allowance(portfolioMain.address, avalancheYieldAdapter.address)).to.equal(ethers.constants.MaxUint256);
        debugLog("9.1 All market disablement, error code, and adapter detachment checks verified");
    });

    it("Should revoke the old adapter's token allowances when it is replaced", async () => {
        const usdt = await f.deployMockToken("USDT", 18);
        const USDT = Utils.fromUtf8("USDT");
        await f.addToken(portfolioMain, portfolioSub, usdt, 0.5);
        await f.addAvalancheBenqiMarket(portfolioMain, avalancheYieldAdapter, usdt, "BENQI USDT", "qiUSDT", 8000);
        expect(await usdt.allowance(portfolioMain.address, avalancheYieldAdapter.address)).to.equal(ethers.constants.MaxUint256);

        await portfolioMain.setYieldAdapter(avalancheYieldAdapter.address);
        expect(await usdt.allowance(portfolioMain.address, avalancheYieldAdapter.address)).to.equal(ethers.constants.MaxUint256);

        await portfolioMain.setYieldAdapter(ethers.constants.AddressZero);
        expect(await usdt.allowance(portfolioMain.address, avalancheYieldAdapter.address)).to.equal(0);
    });

    it("Should keep AvalancheYieldAdapter principal on mint rounding, enforce supply loss cap, and allow unified dust tolerance on withdraw", async () => {
        markSyntheticDriftTest(); // Intentionally leaves >maxDust storage shortfall on usdt in mockQiUsdt
        debugLog("\n=== [Test 10] Mint Rounding Left In Principal, Supply Loss Cap & Unified Dust Tolerance ===");
        const usdt = await f.deployMockToken("USDT", 18);
        const USDT = Utils.fromUtf8("USDT");
        await f.addToken(portfolioMain, portfolioSub, usdt, 0.5);
        const mockQiUsdt = await f.addAvalancheBenqiMarket(portfolioMain, avalancheYieldAdapter, usdt, "BENQI USDT", "qiUSDT", 10000);

        // 1. Simulate 1-wei Compound mint rounding loss -> principalStaked stays 100e18, the position is 1 wei lower
        await mockQiUsdt.setMockMintRoundingLoss(1);
        await usdt.mint(portfolioMain.address, Utils.toWei("100"));
        await avalancheYieldAdapter.rebalanceYield(USDT);

        const credited = Utils.toWei("100").sub(1);
        debugLog("10.1 After 1-wei mint loss -> principal:", fmt(await avalancheYieldAdapter.principalStaked(usdt.address)));
        expect(await avalancheYieldAdapter.principalStaked(usdt.address)).to.equal(Utils.toWei("100"));

        // 2. Simulate postUnderlying <= preUnderlying -> reverts with MintFailed(0)
        await mockQiUsdt.setMockMintRoundingLoss(100);
        await usdt.mint(portfolioMain.address, 100);
        debugLog("10.2 Rebalancing 100 wei w/ 100 wei loss -> expect MintFailed(0)");
        await expect(avalancheYieldAdapter.rebalanceYield(USDT))
            .to.be.revertedWithCustomError(avalancheYieldAdapter, "MintFailed")
            .withArgs(0);
        await mockQiUsdt.setMockMintRoundingLoss(0);

        // Remove the extra 100 wei again
        await ethers.provider.send("hardhat_impersonateAccount", [portfolioMain.address]);
        const portfolioSigner = await ethers.getSigner(portfolioMain.address);
        await f.setHardhatBalance(portfolioSigner, Utils.toWei("1"));
        await usdt.connect(portfolioSigner).transfer(owner.address, 100);
        expect(await avalancheYieldAdapter.principalStaked(usdt.address)).to.equal(Utils.toWei("100"));

        const expectedHex = ethers.utils.hexZeroPad(credited.toHexString(), 32);
        let underlyingSlotKey = "";
        for (let slot = 5; slot <= 12; slot++) {
            const candidateKey = ethers.utils.solidityKeccak256(["uint256", "uint256"], [avalancheYieldAdapter.address, slot]);
            const val = await ethers.provider.getStorageAt(mockQiUsdt.address, candidateKey);
            if (val === expectedHex) {
                underlyingSlotKey = candidateKey;
                break;
            }
        }
        expect(underlyingSlotKey).to.not.equal("");

        await expect(avalancheYieldAdapter.connect(portfolioSigner).onWithdraw(usdt.address, Utils.toWei("100")))
            .to.emit(avalancheYieldAdapter, "Withdrawn")
            .withArgs(usdt.address, credited);
        expect(await avalancheYieldAdapter.principalStaked(usdt.address)).to.equal(0);
        await usdt.connect(portfolioSigner).transfer(owner.address, await usdt.balanceOf(portfolioMain.address));
        await ethers.provider.send("hardhat_stopImpersonatingAccount", [portfolioMain.address]);

        // 4. Shortfall exceeding unified maxDust (10^11 wei for 18-decimal token) reverts with YieldWithdrawalShortfall
        await usdt.mint(portfolioMain.address, Utils.toWei("10"));
        await avalancheYieldAdapter.rebalanceYield(USDT);

        const excessiveShortfall = BigNumber.from(10).pow(11).add(2);
        await ethers.provider.send("hardhat_setStorageAt", [
            mockQiUsdt.address,
            underlyingSlotKey,
            ethers.utils.hexZeroPad(Utils.toWei("10").sub(excessiveShortfall).toHexString(), 32),
        ]);

        await portfolioMain.grantRole(await portfolioMain.PORTFOLIO_BRIDGE_ROLE(), owner.address);
        const withdrawUsdtXfer = {
            nonce: 0,
            transaction: 0, // Tx.WITHDRAW
            trader: Utils.addressToBytes32(trader1.address),
            symbol: USDT,
            quantity: Utils.toWei("10"),
            timestamp: BigNumber.from(await f.latestTime()),
            customdata: Utils.emptyCustomData(),
        };
        debugLog("10.3 Testing shortfall > maxDust (1e11 + 2 wei) -> expect YieldWithdrawalShortfall");
        await expect(portfolioMain.processXFerPayload(withdrawUsdtXfer))
            .to.be.revertedWithCustomError(portfolioMain, "YieldWithdrawalShortfall");

        // 5. Excessive supply-time mint loss (> maxDust = 10^11 wei) reverts with MintFailed(loss),
        // while a mint loss == maxDust (10^11 wei) succeeds and is cleanly handled on full withdrawal
        const usdt2 = await f.deployMockToken("USDT2", 18);
        const USDT2 = Utils.fromUtf8("USDT2");
        await f.addToken(portfolioMain, portfolioSub, usdt2, 0.5);
        const mockQiUsdt2 = await f.addAvalancheBenqiMarket(portfolioMain, avalancheYieldAdapter, usdt2, "BENQI USDT2", "qiUSDT2", 10000);

        const excessiveMintLoss = BigNumber.from(10).pow(11).add(50);
        await mockQiUsdt2.setMockMintRoundingLoss(excessiveMintLoss);
        await usdt2.mint(portfolioMain.address, Utils.toWei("20"));
        debugLog("10.4a Rebalancing 20 USDT2 w/ excessive loss:", excessiveMintLoss.toString(), "wei -> expect MintFailed");
        await expect(avalancheYieldAdapter.rebalanceYield(USDT2))
            .to.be.revertedWithCustomError(avalancheYieldAdapter, "MintFailed")
            .withArgs(excessiveMintLoss);

        const maxDust = BigNumber.from(10).pow(11);
        await mockQiUsdt2.setMockMintRoundingLoss(maxDust);
        await avalancheYieldAdapter.rebalanceYield(USDT2);
        await mockQiUsdt2.setMockMintRoundingLoss(0);

        debugLog("10.4b After rebalance w/ maxDust (1e11 wei) loss -> principalStaked:", fmt(await avalancheYieldAdapter.principalStaked(usdt2.address)));
        const balBefore = await usdt2.balanceOf(trader1.address);
        await portfolioMain.processXFerPayload({
            ...withdrawUsdtXfer,
            symbol: USDT2,
            nonce: 1,
            quantity: Utils.toWei("20"),
        });
        const paidOut = (await usdt2.balanceOf(trader1.address)).sub(balBefore);
        debugLog("10.4c After full withdraw (0 fees) -> paidOut:", fmt(paidOut), "| principalStaked:", fmt(await avalancheYieldAdapter.principalStaked(usdt2.address)));
        expect(paidOut).to.equal(Utils.toWei("20").sub(maxDust));
        expect(await avalancheYieldAdapter.principalStaked(usdt2.address)).to.equal(0);
    });

    it("Should support AvalancheYieldAdapter withdrawPrincipalToPortfolio, sweepToken, and claimAndSweepBenqiRewards", async () => {
        debugLog("\n=== [Test 11] withdrawPrincipalToPortfolio, sweepToken & claimAndSweepBenqiRewards ===");
        await f.depositNative(portfolioMain, trader1, "100");
        await avalancheYieldAdapter.rebalanceYield(AVAX);
        expect(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)).to.equal(Utils.toWei("80"));

        await avalancheYieldAdapter.withdrawPrincipalToPortfolio(ethers.constants.AddressZero);
        debugLog(
            "11.1 After withdrawPrincipalToPortfolio -> staked:",
            fmt(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)),
            "| pmIdle:",
            fmt(await ethers.provider.getBalance(portfolioMain.address))
        );
        expect(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)).to.equal(0);
        expect(await ethers.provider.getBalance(portfolioMain.address)).to.equal(Utils.toWei("100"));

        await avalancheYieldAdapter.withdrawPrincipalToPortfolio(ethers.constants.AddressZero);

        await expect(
            avalancheYieldAdapter.connect(trader1).claimAndSweepBenqiRewards(ethers.constants.AddressZero, owner.address)
        ).to.be.reverted;
        await expect(
            avalancheYieldAdapter.claimAndSweepBenqiRewards(ethers.constants.AddressZero, ethers.constants.AddressZero)
        ).to.be.revertedWithCustomError(avalancheYieldAdapter, "ZeroAddress");
        await expect(
            avalancheYieldAdapter.claimAndSweepBenqiRewards(ethers.constants.AddressZero, owner.address)
        ).to.be.revertedWithCustomError(avalancheYieldAdapter, "ZeroAddress");

        const qiToken = await f.deployMockToken("QI", 18);
        const usdt = await f.deployMockToken("USDT", 18);
        await f.addToken(portfolioMain, portfolioSub, usdt, 0.5);
        const mockQiUsdt = await f.addAvalancheBenqiMarket(portfolioMain, avalancheYieldAdapter, usdt, "BENQI USDT", "qiUSDT", 8000);

        const MockComptrollerFactory = await ethers.getContractFactory("MockBenqiComptroller");
        const mockComptroller = await MockComptrollerFactory.deploy(qiToken.address);
        await avalancheYieldAdapter.setComptroller(mockComptroller.address);

        await expect(avalancheYieldAdapter.claimAndSweepBenqiRewards(usdt.address, owner.address))
            .to.be.revertedWithCustomError(avalancheYieldAdapter, "InvalidMarketConfiguration");
        await expect(avalancheYieldAdapter.claimAndSweepBenqiRewards(mockQiUsdt.address, owner.address))
            .to.be.revertedWithCustomError(avalancheYieldAdapter, "InvalidMarketConfiguration");
        await expect(avalancheYieldAdapter.sweepToken(mockQiUsdt.address, owner.address))
            .to.be.revertedWithCustomError(avalancheYieldAdapter, "InvalidMarketConfiguration");

        await qiToken.mint(mockComptroller.address, Utils.toWei("12"));
        await owner.sendTransaction({ to: mockComptroller.address, value: Utils.toWei("3") });
        await mockComptroller.setRewardAccrued(0, avalancheYieldAdapter.address, Utils.toWei("12"));
        await mockComptroller.setRewardAccrued(1, avalancheYieldAdapter.address, Utils.toWei("3"));

        const avaxBefore = await ethers.provider.getBalance(treasurySafe.address);
        await expect(avalancheYieldAdapter.claimAndSweepBenqiRewards(qiToken.address, treasurySafe.address))
            .to.emit(avalancheYieldAdapter, "RewardsClaimedAndSwept")
            .withArgs(qiToken.address, treasurySafe.address, Utils.toWei("12"))
            .and.to.emit(avalancheYieldAdapter, "RewardsClaimedAndSwept")
            .withArgs(ethers.constants.AddressZero, treasurySafe.address, Utils.toWei("3"));

        debugLog(
            "11.2 Swept QI:",
            fmt(await qiToken.balanceOf(treasurySafe.address)),
            "| Swept AVAX:",
            fmt((await ethers.provider.getBalance(treasurySafe.address)).sub(avaxBefore))
        );
        expect(await qiToken.balanceOf(treasurySafe.address)).to.equal(Utils.toWei("12"));
        expect((await ethers.provider.getBalance(treasurySafe.address)).sub(avaxBefore)).to.equal(Utils.toWei("3"));

        await mockComptroller.setShouldRevert(true);
        await qiToken.mint(avalancheYieldAdapter.address, Utils.toWei("2"));
        await owner.sendTransaction({ to: avalancheYieldAdapter.address, value: Utils.toWei("1") });

        const avaxBeforeFallback = await ethers.provider.getBalance(treasurySafe.address);
        await expect(avalancheYieldAdapter.claimAndSweepBenqiRewards(qiToken.address, treasurySafe.address))
            .to.emit(avalancheYieldAdapter, "RewardsClaimedAndSwept")
            .withArgs(qiToken.address, treasurySafe.address, Utils.toWei("2"))
            .and.to.emit(avalancheYieldAdapter, "RewardsClaimedAndSwept")
            .withArgs(ethers.constants.AddressZero, treasurySafe.address, Utils.toWei("1"));
        expect((await ethers.provider.getBalance(treasurySafe.address)).sub(avaxBeforeFallback)).to.equal(Utils.toWei("1"));

        const airdrop = await f.deployMockToken("AIR", 18);
        await airdrop.mint(avalancheYieldAdapter.address, Utils.toWei("5"));
        await expect(avalancheYieldAdapter.sweepToken(airdrop.address, treasurySafe.address))
            .to.emit(avalancheYieldAdapter, "RewardsClaimedAndSwept")
            .withArgs(airdrop.address, treasurySafe.address, Utils.toWei("5"));
        expect(await airdrop.balanceOf(treasurySafe.address)).to.equal(Utils.toWei("5"));
    });

    it("Should settle FIFO idle-first in impaired BENQI market, pull exact shortfall, and rescue liquidity via keeper/admin", async () => {
        markSyntheticDriftTest(); // Direct processXFerPayload bypasses Subnet burn
        debugLog("\n=== [Test 12] Impaired BENQI FIFO Idle-First Settlement, Exact Shortfall & Keeper Refill ===");
        await f.depositNative(portfolioMain, trader1, "100");
        await avalancheYieldAdapter.rebalanceYield(AVAX);
        expect(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)).to.equal(Utils.toWei("80"));

        // 1. Partially liquid (liq=25 < staked=80, idle=20): withdraw 30 AVAX -> consumes 20 idle + pulls exact 10 shortfall from BENQI!
        await ethers.provider.send("hardhat_setBalance", [mockQiAvax.address, Utils.toWei("25").toHexString()]);
        await portfolioMain.grantRole(await portfolioMain.PORTFOLIO_BRIDGE_ROLE(), owner.address);

        const traderBalBefore = await ethers.provider.getBalance(trader1.address);
        await portfolioMain.processXFerPayload({
            nonce: 0,
            transaction: 0, // Tx.WITHDRAW
            trader: Utils.addressToBytes32(trader1.address),
            symbol: AVAX,
            quantity: Utils.toWei("30"),
            timestamp: BigNumber.from(await f.latestTime()),
            customdata: Utils.emptyCustomData(),
        });
        debugLog(
            "12.1 FIFO shortfall withdraw (liq=25, withdraw=30 -> 20 idle + 10 pool) -> staked:",
            fmt(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)),
            "| pmIdle:",
            fmt(await ethers.provider.getBalance(portfolioMain.address))
        );
        expect((await ethers.provider.getBalance(trader1.address)).sub(traderBalBefore)).to.equal(Utils.toWei("30"));
        expect(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)).to.equal(Utils.toWei("70"));
        expect(await ethers.provider.getBalance(portfolioMain.address)).to.equal(0);

        // 2. Keeper `rebalanceYield(AVAX)` at 8000 bps refills the depleted idle buffer from remaining 15 AVAX pool cash:
        //    total user funds = 0 + 70 = 70 -> targetStaked = 56 -> pulls min(14, liq=15) = 14 AVAX into PortfolioMain!
        await avalancheYieldAdapter.rebalanceYield(AVAX);
        expect(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)).to.equal(Utils.toWei("56"));
        expect(await ethers.provider.getBalance(portfolioMain.address)).to.equal(Utils.toWei("14"));

        // 3. Remaining pool cash is 1 AVAX (15 - 14): withdrawing 15 AVAX consumes 14 idle + 1 remaining pool cash cleanly!
        await portfolioMain.processXFerPayload({
            nonce: 1,
            transaction: 0,
            trader: Utils.addressToBytes32(trader1.address),
            symbol: AVAX,
            quantity: Utils.toWei("15"),
            timestamp: BigNumber.from(await f.latestTime()),
            customdata: Utils.emptyCustomData(),
        });
        debugLog(
            "12.2 Drained final 14 idle + 1 pool cash -> staked:",
            fmt(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)),
            "| pmIdle:",
            fmt(await ethers.provider.getBalance(portfolioMain.address))
        );
        expect(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)).to.equal(Utils.toWei("55"));
        expect(await ethers.provider.getBalance(portfolioMain.address)).to.equal(0);

        // 4. Pool now has 0 cash and idle is 0 -> withdrawing 25 AVAX reverts directly in `onWithdraw` for bridge retry
        debugLog("12.3 Withdrawing 25 AVAX with 0 pool liquidity & 0 idle -> expect revert");
        await expect(
            portfolioMain.processXFerPayload({
                nonce: 2,
                transaction: 0,
                trader: Utils.addressToBytes32(trader1.address),
                symbol: AVAX,
                quantity: Utils.toWei("25"),
                timestamp: BigNumber.from(await f.latestTime()),
                customdata: Utils.emptyCustomData(),
            })
        ).to.be.revertedWith("MockQiAvax: native transfer failed");
    });
    it("Should cover mint-rounding dust from fundBridgeFeeBuffer on final withdrawal so user receives 100% payout and removeToken succeeds", async () => {
        debugLog("\n=== [Test 13] fundBridgeFeeBuffer Dust Coverage & Clean removeToken ===");
        const usdt = await f.deployMockToken("USDT", 18);
        const USDT = Utils.fromUtf8("USDT");
        await f.addToken(portfolioMain, portfolioSub, usdt, 0.5);
        const mockQiUsdt = await f.addAvalancheBenqiMarket(portfolioMain, avalancheYieldAdapter, usdt, "BENQI USDT", "qiUSDT", 5000);

        const usdtAuditCtx = (traderAddr = trader1.address): AuditAssetContext => ({
            suite: "TestAvalancheYieldAdapter :: Test 13",
            portfolioMain,
            portfolioSub,
            yieldAdapter: avalancheYieldAdapter,
            hostSymbol: USDT,
            underlyingAddress: usdt.address,
            decimals: 18,
            trader: traderAddr,
            allowSyntheticBackingDrift: true,
        });

        // Mint 20 USDT to PM and rebalance at 5000 bps with 500 wei mint loss -> 10 USDT idle, (10 USDT - 500 wei) staked
        const mintLoss = BigNumber.from(500);
        await mockQiUsdt.setMockMintRoundingLoss(mintLoss);
        await usdt.mint(portfolioMain.address, Utils.toWei("20"));
        await auditStep("13.1a Rebalance 20 USDT at 50% with 500-wei mint loss", usdtAuditCtx(), async () =>
            avalancheYieldAdapter.rebalanceYield(USDT)
        );
        await mockQiUsdt.setMockMintRoundingLoss(0);

        // Fund 1000 wei into bridgeFeeCollected[USDT] via admin fundBridgeFeeBuffer
        await usdt.mint(owner.address, 1000);
        await usdt.connect(owner).approve(portfolioMain.address, 1000);
        await auditStep("13.1b Admin fundBridgeFeeBuffer(USDT, 1000 wei)", usdtAuditCtx(owner.address), async () =>
            portfolioMain.fundBridgeFeeBuffer(USDT, 1000)
        );

        await portfolioMain.grantRole(await portfolioMain.PORTFOLIO_BRIDGE_ROLE(), owner.address);
        const withdraw1 = {
            nonce: 0,
            transaction: 0,
            trader: Utils.addressToBytes32(trader1.address),
            symbol: USDT,
            quantity: Utils.toWei("10"),
            timestamp: BigNumber.from(await f.latestTime()),
            customdata: Utils.emptyCustomData(),
        };
        await auditStep("13.2 User 1 withdraw 10 USDT from idle", usdtAuditCtx(trader1.address), async () =>
            portfolioMain.processXFerPayload(withdraw1)
        );

        const balBefore = await usdt.balanceOf(trader2.address);
        await auditStep("13.3 User 2 final 10 USDT withdraw (500-wei shortfall covered by fee buffer)", usdtAuditCtx(trader2.address), async () =>
            portfolioMain.processXFerPayload({
                ...withdraw1,
                nonce: 1,
                trader: Utils.addressToBytes32(trader2.address),
                quantity: Utils.toWei("10"),
            })
        );
        const paidUser2 = (await usdt.balanceOf(trader2.address)).sub(balBefore);
        const remainingFees = await portfolioMain.bridgeFeeCollected(USDT);
        expect(paidUser2).to.equal(Utils.toWei("10"));
        expect(remainingFees).to.equal(500);
        expect(await avalancheYieldAdapter.principalStaked(usdt.address)).to.equal(0);

        await auditStep("13.4 Collect remaining 500-wei USDT bridge fees", usdtAuditCtx(), async () =>
            portfolioMain.collectBridgeFees([USDT])
        );
        await portfolioMain.pause();
        await expect(portfolioMain.removeToken(USDT, srcChainListOrgId))
            .to.emit(portfolioMain, "ParameterUpdated")
            .withArgs(USDT, "P-REMOVETOKEN", 0, 0);
        await portfolioMain.unpause();
        debugLog("13.4 Collected remaining 500 wei fees & removed USDT cleanly");
    });

    it("Should cover remaining AvalancheYieldAdapter _supply and _withdraw edge branches (unsupported token, residual allowance, and zero available balance)", async () => {
        debugLog("\n=== [Test 14] AvalancheYieldAdapter _supply & _withdraw Edge Branches ===");
        const unconfiguredToken = await f.deployMockToken("UNCFG", 18);

        await ethers.provider.send("hardhat_impersonateAccount", [portfolioMain.address]);
        const pmSigner = await ethers.getSigner(portfolioMain.address);
        await f.setHardhatBalance(pmSigner, Utils.toWei("1"));

        const probeHex = ethers.utils.hexZeroPad(Utils.toWei("123456789").toHexString(), 32);
        let principalSlot = -1;
        for (let slot = 0; slot <= 320; slot++) {
            const candidate = ethers.utils.solidityKeccak256(["uint256", "uint256"], [unconfiguredToken.address, slot]);
            const orig = await ethers.provider.getStorageAt(avalancheYieldAdapter.address, candidate);
            await ethers.provider.send("hardhat_setStorageAt", [avalancheYieldAdapter.address, candidate, probeHex]);
            if ((await avalancheYieldAdapter.principalStaked(unconfiguredToken.address)).eq(Utils.toWei("123456789"))) {
                principalSlot = slot;
                await ethers.provider.send("hardhat_setStorageAt", [avalancheYieldAdapter.address, candidate, orig]);
                break;
            }
            await ethers.provider.send("hardhat_setStorageAt", [avalancheYieldAdapter.address, candidate, orig]);
        }
        expect(principalSlot).to.be.gte(0);

        const uncfgPrincipalKey = ethers.utils.solidityKeccak256(
            ["uint256", "uint256"],
            [unconfiguredToken.address, principalSlot]
        );
        await ethers.provider.send("hardhat_setStorageAt", [
            avalancheYieldAdapter.address,
            uncfgPrincipalKey,
            ethers.utils.hexZeroPad(Utils.toWei("1").toHexString(), 32),
        ]);
        await expect(avalancheYieldAdapter.connect(pmSigner).onWithdraw(unconfiguredToken.address, Utils.toWei("1")))
            .to.be.revertedWithCustomError(avalancheYieldAdapter, "TokenNotSupported");
        await ethers.provider.send("hardhat_setStorageAt", [
            avalancheYieldAdapter.address,
            uncfgPrincipalKey,
            ethers.constants.HashZero,
        ]);

        const dai = await f.deployMockToken("DAI", 18);
        const DAI = Utils.fromUtf8("DAI");
        await f.addToken(portfolioMain, portfolioSub, dai, 0.5);
        const mockQiDai = await f.addAvalancheBenqiMarket(portfolioMain, avalancheYieldAdapter, dai, "BENQI DAI", "qiDAI", 10000);

        await ethers.provider.send("hardhat_impersonateAccount", [avalancheYieldAdapter.address]);
        const adapterSigner = await ethers.getSigner(avalancheYieldAdapter.address);
        await f.setHardhatBalance(adapterSigner, Utils.toWei("1"));
        await dai.connect(adapterSigner).approve(mockQiDai.address, 5);
        await f.setHardhatBalance(adapterSigner, BigNumber.from(0));
        await ethers.provider.send("hardhat_stopImpersonatingAccount", [avalancheYieldAdapter.address]);

        await dai.mint(portfolioMain.address, Utils.toWei("10"));
        await avalancheYieldAdapter.rebalanceYield(DAI);
        debugLog("14.1 Residual allowance rebalance -> staked:", fmt(await avalancheYieldAdapter.principalStaked(dai.address)));
        expect(await avalancheYieldAdapter.principalStaked(dai.address)).to.equal(Utils.toWei("10"));

        const expectedHex = ethers.utils.hexZeroPad(Utils.toWei("10").toHexString(), 32);
        let slotKey = "";
        for (let slot = 5; slot <= 12; slot++) {
            const candidate = ethers.utils.solidityKeccak256(["uint256", "uint256"], [avalancheYieldAdapter.address, slot]);
            if ((await ethers.provider.getStorageAt(mockQiDai.address, candidate)) === expectedHex) {
                slotKey = candidate;
                break;
            }
        }
        expect(slotKey).to.not.equal("");

        await ethers.provider.send("hardhat_setStorageAt", [
            mockQiDai.address,
            slotKey,
            ethers.constants.HashZero,
        ]);

        await expect(avalancheYieldAdapter.connect(pmSigner).onWithdraw(dai.address, Utils.toWei("1")))
            .to.not.emit(avalancheYieldAdapter, "Withdrawn");
        debugLog("14.2 Zero available balance withdraw -> staked:", fmt(await avalancheYieldAdapter.principalStaked(dai.address)));
        expect(await avalancheYieldAdapter.principalStaked(dai.address)).to.equal(0);

        await ethers.provider.send("hardhat_stopImpersonatingAccount", [portfolioMain.address]);
    });

    it("Should cover remaining AvalancheYieldAdapter else branches (idempotent market config, disable unconfigured market, AVAX-only reward sweep, and zero-balance reward sweeps)", async () => {
        debugLog("\n=== [Test 15] Remaining AvalancheYieldAdapter Else Branches ===");
        const unconfiguredToken = await f.deployMockToken("UNCFG2", 18);
        const qiToken = await f.deployMockToken("QI", 18);

        await expect(avalancheYieldAdapter.setBenqiMarket(ethers.constants.AddressZero, mockQiAvax.address))
            .to.emit(avalancheYieldAdapter, "MarketUpdated")
            .withArgs(ethers.constants.AddressZero, mockQiAvax.address);

        await expect(avalancheYieldAdapter.disableTokenRoute(unconfiguredToken.address))
            .to.emit(avalancheYieldAdapter, "MarketUpdated")
            .withArgs(unconfiguredToken.address, ethers.constants.AddressZero);

        const MockComptrollerFactory = await ethers.getContractFactory("MockBenqiComptroller");
        const mockComptroller = await MockComptrollerFactory.deploy(qiToken.address);
        await avalancheYieldAdapter.setComptroller(mockComptroller.address);

        await expect(avalancheYieldAdapter.claimAndSweepBenqiRewards(ethers.constants.AddressZero, treasurySafe.address))
            .to.not.emit(avalancheYieldAdapter, "RewardsClaimedAndSwept");
        await expect(avalancheYieldAdapter.claimAndSweepBenqiRewards(qiToken.address, treasurySafe.address))
            .to.not.emit(avalancheYieldAdapter, "RewardsClaimedAndSwept");

        await owner.sendTransaction({ to: avalancheYieldAdapter.address, value: Utils.toWei("1") });
        await expect(avalancheYieldAdapter.claimAndSweepBenqiRewards(ethers.constants.AddressZero, treasurySafe.address))
            .to.emit(avalancheYieldAdapter, "RewardsClaimedAndSwept")
            .withArgs(ethers.constants.AddressZero, treasurySafe.address, Utils.toWei("1"));
        debugLog("15.1 Swept 1 AVAX via claimAndSweepBenqiRewards(address(0))");

        const NoopTransferFactory = await ethers.getContractFactory("MockToken");
        const usdt = await NoopTransferFactory.deploy("NOOP", "NOOP", 18);
        const NOOP = Utils.fromUtf8("NOOP");
        await f.addToken(portfolioMain, portfolioSub, usdt, 0.5);
        await f.addAvalancheBenqiMarket(portfolioMain, avalancheYieldAdapter, usdt, "BENQI NOOP", "qiNOOP", 10000);

        await usdt.mint(portfolioMain.address, Utils.toWei("10"));
        await avalancheYieldAdapter.rebalanceYield(NOOP);
        await avalancheYieldAdapter.withdrawPrincipalToPortfolio(usdt.address);
        debugLog("15.2 Unwound NOOP market principal:", fmt(await avalancheYieldAdapter.principalStaked(usdt.address)));
        expect(await avalancheYieldAdapter.principalStaked(usdt.address)).to.equal(0);
    });

    it("Should route native AVAX to BENQI and ERC-20 USDC to Aave V4 simultaneously on Avalanche C-Chain", async () => {
        debugLog("\n=== [Test 16] Simultaneous BENQI (AVAX) + Aave V4 (USDC) Routing on C-Chain ===");
        const usdc = await f.deployMockToken("USDC", 6);
        const USDC = Utils.fromUtf8("USDC");
        await f.addToken(portfolioMain, portfolioSub, usdc, 0.5);

        const reserveId = await f.addAvalancheAaveV4Market(
            portfolioMain,
            avalancheYieldAdapter,
            mockAaveV4Spoke,
            usdc,
            8000
        );

        const avaxRoute = await avalancheYieldAdapter.tokenRoutes(ethers.constants.AddressZero);
        const usdcRoute = await avalancheYieldAdapter.tokenRoutes(usdc.address);
        expect(avaxRoute.venue).to.equal(3); // Venue.BENQI
        expect(usdcRoute.venue).to.equal(2); // Venue.AAVE_V4
        expect(usdcRoute.target).to.equal(mockAaveV4Spoke.address);
        expect(usdcRoute.reserveId).to.equal(reserveId);

        const usdcV4Ctx: AuditAssetContext = {
            suite: "TestAvalancheYieldAdapter :: Test 16",
            portfolioMain,
            portfolioSub,
            yieldAdapter: avalancheYieldAdapter,
            hostSymbol: USDC,
            underlyingAddress: usdc.address,
            decimals: 6,
            trader: trader1.address,
        };

        await auditStep("16.0a Deposit 100 AVAX", avaxCtx(), async () =>
            f.depositNative(portfolioMain, trader1, "100")
        );
        await usdc.mint(trader1.address, Utils.parseUnits("10000", 6));
        await auditStep("16.0b Deposit 10,000 USDC (6d)", usdcV4Ctx, async () =>
            f.depositToken(portfolioMain, trader1, usdc, 6, USDC, "10000")
        );

        await auditStep("16.1a Rebalance AVAX -> BENQI (80%)", avaxCtx(), async () =>
            avalancheYieldAdapter.rebalanceYield(AVAX)
        );
        await auditStep("16.1b Rebalance USDC -> Aave V4 Spoke (80%)", usdcV4Ctx, async () =>
            avalancheYieldAdapter.rebalanceYield(USDC)
        );
        expect(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)).to.equal(Utils.toWei("80"));
        expect(await avalancheYieldAdapter.principalStaked(usdc.address)).to.equal(Utils.parseUnits("8000", 6));
        expect(await usdc.balanceOf(portfolioMain.address)).to.equal(Utils.parseUnits("2000", 6));
        expect(await mockAaveV4Spoke.getUserSuppliedAssets(reserveId, avalancheYieldAdapter.address))
            .to.equal(Utils.parseUnits("8000", 6));

        const yieldAmt = Utils.parseUnits("50", 6);
        await usdc.mint(owner.address, yieldAmt);
        await usdc.connect(owner).approve(mockAaveV4Spoke.address, yieldAmt);
        await mockAaveV4Spoke.connect(owner).accrueYield(usdc.address, avalancheYieldAdapter.address, yieldAmt);

        const expectedHarvest = yieldAmt.sub(2);
        await auditStep("16.2 Harvest 50 USDC Aave V4 yield -> bridgeFeeCollected", usdcV4Ctx, async () =>
            avalancheYieldAdapter.harvestYield(USDC)
        );
        expect(await portfolioMain.bridgeFeeCollected(USDC)).to.equal(expectedHarvest);

        await portfolioMain.setYieldStakeBps(USDC, 5000);
        await auditStep("16.3a Rebalance USDC downward to 50% on Aave V4", usdcV4Ctx, async () =>
            avalancheYieldAdapter.rebalanceYield(USDC)
        );
        expect(await avalancheYieldAdapter.principalStaked(usdc.address)).to.equal(Utils.parseUnits("5000", 6));

        await auditStep("16.3b Withdraw all 10,000 USDC (AVAX stays staked on BENQI)", usdcV4Ctx, async () =>
            f.withdrawToken(portfolioSub, trader1, USDC, 6, "10000")
        );
        expect(await avalancheYieldAdapter.principalStaked(usdc.address)).to.equal(0);
        expect(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)).to.equal(Utils.toWei("80"));
    });

    it("Should block switching token venue while principalStaked > 0 and allow switching BENQI <-> Aave V4 once unwound", async () => {
        debugLog("\n=== [Test 17] Venue Switching Guard (BENQI <-> Aave V4) ===");
        const usdt = await f.deployMockToken("USDT", 18);
        const USDT = Utils.fromUtf8("USDT");
        await f.addToken(portfolioMain, portfolioSub, usdt, 0.5);

        const mockQiUsdt = await f.addAvalancheBenqiMarket(portfolioMain, avalancheYieldAdapter, usdt, "BENQI USDT", "qiUSDT", 8000);
        await mockAaveV4Spoke.initReserve(usdt.address);
        const reserveId = await mockAaveV4Spoke.tokenToReserveId(usdt.address);

        await usdt.mint(trader1.address, Utils.toWei("100"));
        await f.depositToken(portfolioMain, trader1, usdt, 18, USDT, "100");
        await avalancheYieldAdapter.rebalanceYield(USDT);
        expect(await avalancheYieldAdapter.principalStaked(usdt.address)).to.equal(Utils.toWei("80"));
        expect(await avalancheYieldAdapter.isQiToken(mockQiUsdt.address)).to.be.true;

        await expect(avalancheYieldAdapter.setAaveV4Token(usdt.address))
            .to.be.revertedWithCustomError(avalancheYieldAdapter, "InvalidMarketConfiguration");
        await expect(avalancheYieldAdapter.setAaveV4Market(usdt.address, mockAaveV4Spoke.address, reserveId))
            .to.be.revertedWithCustomError(avalancheYieldAdapter, "InvalidMarketConfiguration");

        await avalancheYieldAdapter.withdrawPrincipalToPortfolio(usdt.address);
        expect(await avalancheYieldAdapter.principalStaked(usdt.address)).to.equal(0);

        await expect(avalancheYieldAdapter.setAaveV4Token(usdt.address))
            .to.emit(avalancheYieldAdapter, "TokenRouteUpdated")
            .withArgs(usdt.address, 2, mockAaveV4Spoke.address, reserveId);
        expect(await avalancheYieldAdapter.isQiToken(mockQiUsdt.address)).to.be.false;

        await avalancheYieldAdapter.rebalanceYield(USDT);
        debugLog("17.1 Switched USDT BENQI -> Aave V4 -> staked:", fmt(await avalancheYieldAdapter.principalStaked(usdt.address)));
        expect(await avalancheYieldAdapter.principalStaked(usdt.address)).to.equal(Utils.toWei("80"));

        await expect(avalancheYieldAdapter.setBenqiMarket(usdt.address, mockQiUsdt.address))
            .to.be.revertedWithCustomError(avalancheYieldAdapter, "InvalidMarketConfiguration");

        await avalancheYieldAdapter.withdrawPrincipalToPortfolio(usdt.address);
        await expect(avalancheYieldAdapter.setBenqiMarket(usdt.address, mockQiUsdt.address))
            .to.emit(avalancheYieldAdapter, "TokenRouteUpdated")
            .withArgs(usdt.address, 3, mockQiUsdt.address, 0);
        expect(await avalancheYieldAdapter.isQiToken(mockQiUsdt.address)).to.be.true;
        debugLog("17.2 Switched USDT back Aave V4 -> BENQI cleanly");
    });

    it("Should support optional native AVAX <-> WAVAX auto-wrapping when native AVAX is routed to Aave V4", async () => {
        debugLog("\n=== [Test 18] Optional Native AVAX <-> WAVAX Aave V4 Auto-Wrapping ===");
        const wavax = await f.deployMockWrappedToken("WAVAX", 18);
        await mockAaveV4Spoke.initReserve(wavax.address);
        const wavaxReserveId = await mockAaveV4Spoke.tokenToReserveId(wavax.address);

        await expect(avalancheYieldAdapter.setAaveV4Token(ethers.constants.AddressZero))
            .to.be.revertedWithCustomError(avalancheYieldAdapter, "InvalidMarketConfiguration");
        await expect(avalancheYieldAdapter.setAaveV4Market(ethers.constants.AddressZero, mockAaveV4Spoke.address, wavaxReserveId))
            .to.be.revertedWithCustomError(avalancheYieldAdapter, "InvalidMarketConfiguration");

        await expect(avalancheYieldAdapter.setWavax(wavax.address))
            .to.emit(avalancheYieldAdapter, "WavaxUpdated")
            .withArgs(wavax.address);

        await expect(avalancheYieldAdapter.setAaveV4Token(ethers.constants.AddressZero))
            .to.emit(avalancheYieldAdapter, "TokenRouteUpdated")
            .withArgs(ethers.constants.AddressZero, 2, mockAaveV4Spoke.address, wavaxReserveId);

        const avaxWavaxCtx: AuditAssetContext = {
            suite: "TestAvalancheYieldAdapter :: Test 18",
            portfolioMain,
            portfolioSub,
            yieldAdapter: avalancheYieldAdapter,
            hostSymbol: AVAX,
            underlyingAddress: ethers.constants.AddressZero,
            wrappedNativeAddress: wavax.address,
            decimals: 18,
            trader: trader1.address,
        };

        // Deposit 100 native AVAX -> keeper rebalanceYield auto-wraps 80 AVAX into WAVAX and supplies to Aave V4
        await auditStep("18.1a Deposit 100 native AVAX", avaxWavaxCtx, async () =>
            f.depositNative(portfolioMain, trader1, "100")
        );
        await auditStep("18.1b Rebalance AVAX -> auto-wrap WAVAX & supply Aave V4", avaxWavaxCtx, async () =>
            avalancheYieldAdapter.rebalanceYield(AVAX)
        );
        expect(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)).to.equal(Utils.toWei("80"));
        expect(await ethers.provider.getBalance(portfolioMain.address)).to.equal(Utils.toWei("20"));
        expect(await mockAaveV4Spoke.getUserSuppliedAssets(wavaxReserveId, avalancheYieldAdapter.address)).to.equal(Utils.toWei("80"));
        expect(await wavax.balanceOf(avalancheYieldAdapter.address)).to.equal(0);

        await wavax.connect(owner).deposit({ value: Utils.toWei("4") });
        await wavax.connect(owner).approve(mockAaveV4Spoke.address, Utils.toWei("4"));
        await mockAaveV4Spoke.connect(owner).accrueYield(wavax.address, avalancheYieldAdapter.address, Utils.toWei("4"));

        const expectedHarvest = Utils.toWei("4").sub(2);
        await auditStep("18.2 Harvest 4 AVAX yield from Aave V4 WAVAX (auto-unwrap -> native)", avaxWavaxCtx, async () =>
            avalancheYieldAdapter.harvestYield(AVAX)
        );
        expect(await portfolioMain.bridgeFeeCollected(AVAX)).to.equal(expectedHarvest);
        expect(await ethers.provider.getBalance(portfolioMain.address)).to.equal(Utils.toWei("20").add(expectedHarvest));

        // Withdraw 50 AVAX (> 20 idle -> 30 AVAX shortfall auto-unwraps WAVAX -> native AVAX)
        await auditStep("18.3 Shortfall withdraw 50 AVAX (auto-unwraps 30 WAVAX -> native)", avaxWavaxCtx, async () =>
            f.withdrawToken(portfolioSub, trader1, AVAX, 18, "50")
        );
        expect(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)).to.equal(Utils.toWei("50"));
        expect(await ethers.provider.getBalance(portfolioMain.address)).to.equal(expectedHarvest);
        expect(await wavax.balanceOf(avalancheYieldAdapter.address)).to.equal(0);
    });

    it("Should validate Aave V4 admin guards, Hub liquidity caps, and type(uint256).max rounding fallback on AvalancheYieldAdapter", async () => {
        debugLog("\n=== [Test 19] Aave V4 Admin Guards, Liquidity Cap & Max-Fallback on C-Chain ===");
        await expect(avalancheYieldAdapter.setDefaultAaveV4Spoke(ethers.constants.AddressZero))
            .to.be.revertedWithCustomError(avalancheYieldAdapter, "ZeroAddress");
        await expect(avalancheYieldAdapter.setDefaultAaveV4Spoke(mockAaveV4Spoke.address))
            .to.emit(avalancheYieldAdapter, "DefaultAaveV4SpokeUpdated")
            .withArgs(mockAaveV4Spoke.address);
        await expect(avalancheYieldAdapter.setBenqiMarket(ethers.constants.AddressZero, ethers.constants.AddressZero))
            .to.be.revertedWithCustomError(avalancheYieldAdapter, "ZeroAddress");

        const usdc = await f.deployMockToken("USDC", 6);
        const USDC = Utils.fromUtf8("USDC");
        await f.addToken(portfolioMain, portfolioSub, usdc, 0.5);

        await expect(avalancheYieldAdapter.setAaveV4Token(usdc.address))
            .to.be.revertedWithCustomError(avalancheYieldAdapter, "InvalidMarketConfiguration");

        await mockAaveV4Spoke.initReserve(usdc.address);
        const reserveId = await mockAaveV4Spoke.tokenToReserveId(usdc.address);

        await mockAaveV4Spoke.setReserveStatus(reserveId, true, false);
        await expect(avalancheYieldAdapter.setAaveV4Token(usdc.address))
            .to.be.revertedWithCustomError(avalancheYieldAdapter, "InvalidMarketConfiguration");
        await expect(avalancheYieldAdapter.setAaveV4Market(usdc.address, ethers.constants.AddressZero, reserveId))
            .to.be.revertedWithCustomError(avalancheYieldAdapter, "InvalidMarketConfiguration");

        await mockAaveV4Spoke.setReserveStatus(reserveId, false, true);
        await expect(avalancheYieldAdapter.setAaveV4Token(usdc.address))
            .to.be.revertedWithCustomError(avalancheYieldAdapter, "InvalidMarketConfiguration");
        await mockAaveV4Spoke.setReserveStatus(reserveId, false, false);

        await avalancheYieldAdapter.setAaveV4Market(usdc.address, ethers.constants.AddressZero, reserveId);
        await portfolioMain.setYieldStakeBps(USDC, 8000);

        await usdc.mint(trader1.address, Utils.parseUnits("1000", 6));
        await f.depositToken(portfolioMain, trader1, usdc, 6, USDC, "1000");
        await avalancheYieldAdapter.rebalanceYield(USDC);
        debugLog("19.1 Rebalanced 1000 USDC -> staked:", fmt(await avalancheYieldAdapter.principalStaked(usdc.address), 6));
        expect(await avalancheYieldAdapter.principalStaked(usdc.address)).to.equal(Utils.parseUnits("800", 6));

        await mockAaveV4Spoke.setReserveStatus(reserveId, true, false);
        expect(await avalancheYieldAdapter.getAvailableLiquidity(usdc.address)).to.equal(0);
        await mockAaveV4Spoke.setReserveStatus(reserveId, false, false);
        expect(await avalancheYieldAdapter.getAvailableLiquidity(usdc.address)).to.equal(Utils.parseUnits("800", 6));

        await mockAaveV4Spoke.setBurnExtraOnWithdraw(reserveId, 1);
        await avalancheYieldAdapter.withdrawPrincipalToPortfolio(usdc.address);
        await mockAaveV4Spoke.setBurnExtraOnWithdraw(reserveId, 0);

        expect(await avalancheYieldAdapter.principalStaked(usdc.address)).to.equal(0);
        expect(await usdc.balanceOf(portfolioMain.address)).to.equal(Utils.parseUnits("1000", 6));
        debugLog("19.2 Aave V4 admin guards, paused liquidity=0, and type(uint256).max fallback verified");
    });

    it("Should cover all remaining AvalancheYieldAdapter branches (re-init, non-admin setters, BENQI->BENQI, AaveV4 idempotency/spoke/reserve migration, WAVAX alias, zero-WAVAX reverts, and 0-withdrawn AaveV4)", async () => {
        debugLog("\n=== [Test 20] Remaining AvalancheYieldAdapter Branch & Statement Coverage ===");

        await expect(
            avalancheYieldAdapter.initialize(
                portfolioMain.address,
                mockAaveV3Provider.address,
                mockAaveV4Spoke.address
            )
        ).to.be.reverted;

        await expect(avalancheYieldAdapter.connect(trader1).setComptroller(ethers.constants.AddressZero)).to.be.reverted;
        await expect(avalancheYieldAdapter.connect(trader1).setDefaultAaveV4Spoke(mockAaveV4Spoke.address)).to.be.reverted;
        await expect(avalancheYieldAdapter.connect(trader1).setWavax(ethers.constants.AddressZero)).to.be.reverted;
        await expect(avalancheYieldAdapter.connect(trader1).setAaveV4Market(ethers.constants.AddressZero, mockAaveV4Spoke.address, 0)).to.be.reverted;
        await expect(avalancheYieldAdapter.connect(trader1).setAaveV4Token(ethers.constants.AddressZero)).to.be.reverted;
        await expect(avalancheYieldAdapter.connect(trader1).disableTokenRoute(ethers.constants.AddressZero)).to.be.reverted;
        debugLog("20.1 Verified re-init & non-admin reverts");

        const unconfigured = await f.deployMockToken("UNCFG", 18);
        const UNCFG = Utils.fromUtf8("UNCFG");
        await f.addToken(portfolioMain, portfolioSub, unconfigured, 0.5);

        const AvalancheYieldAdapterFactory = await ethers.getContractFactory("AvalancheYieldAdapter");
        const bareAdapter = await upgrades.deployProxy(
            AvalancheYieldAdapterFactory,
            [portfolioMain.address, ethers.constants.AddressZero, ethers.constants.AddressZero],
            { kind: "transparent" }
        );
        await bareAdapter.deployed();

        await expect(
            bareAdapter.setAaveV4Market(unconfigured.address, ethers.constants.AddressZero, 0)
        ).to.be.revertedWithCustomError(bareAdapter, "ZeroAddress");
        await expect(
            bareAdapter.setAaveV4Token(unconfigured.address)
        ).to.be.revertedWithCustomError(bareAdapter, "ZeroAddress");

        // BENQI -> BENQI market switch (while staked -> revert; once unwound -> clears old isQiToken)
        const MockQiToken = await ethers.getContractFactory("MockQiToken");
        const qiToken1 = await MockQiToken.deploy(unconfigured.address, "Mock qiToken 1", "qiUNCFG1");
        const qiToken2 = await MockQiToken.deploy(unconfigured.address, "Mock qiToken 2", "qiUNCFG2");

        await avalancheYieldAdapter.setBenqiMarket(unconfigured.address, qiToken1.address);
        await portfolioMain.setYieldStakeBps(UNCFG, 10000);
        expect(await avalancheYieldAdapter.isQiToken(qiToken1.address)).to.equal(true);

        await unconfigured.mint(portfolioMain.address, Utils.toWei("10"));
        await avalancheYieldAdapter.rebalanceYield(UNCFG);
        debugLog("20.2 Staked 10 UNCFG via rebalanceYield -> staked:", fmt(await avalancheYieldAdapter.principalStaked(unconfigured.address)));

        await expect(
            avalancheYieldAdapter.setBenqiMarket(unconfigured.address, qiToken2.address)
        ).to.be.revertedWithCustomError(avalancheYieldAdapter, "InvalidMarketConfiguration");

        await avalancheYieldAdapter.withdrawPrincipalToPortfolio(unconfigured.address);
        await avalancheYieldAdapter.setBenqiMarket(unconfigured.address, qiToken2.address);
        expect(await avalancheYieldAdapter.isQiToken(qiToken1.address)).to.equal(false);
        expect(await avalancheYieldAdapter.isQiToken(qiToken2.address)).to.equal(true);

        await mockAaveV4Spoke.initReserve(unconfigured.address);
        const uncfgReserveId = await mockAaveV4Spoke.tokenToReserveId(unconfigured.address);

        await avalancheYieldAdapter.setAaveV4Market(unconfigured.address, mockAaveV4Spoke.address, uncfgReserveId);
        expect(await avalancheYieldAdapter.isQiToken(qiToken2.address)).to.equal(false);

        await avalancheYieldAdapter.rebalanceYield(UNCFG);
        await expect(
            avalancheYieldAdapter.setAaveV4Market(unconfigured.address, mockAaveV4Spoke.address, uncfgReserveId)
        ).to.emit(avalancheYieldAdapter, "TokenRouteUpdated");
        await expect(
            avalancheYieldAdapter.setAaveV4Token(unconfigured.address)
        ).to.emit(avalancheYieldAdapter, "TokenRouteUpdated");

        const MockAaveV4Hub = await ethers.getContractFactory("MockAaveV4Hub");
        const hub2 = await MockAaveV4Hub.deploy();
        const MockAaveV4Spoke = await ethers.getContractFactory("MockAaveV4Spoke");
        const spoke2 = await MockAaveV4Spoke.deploy(hub2.address);
        const dummy = await f.deployMockToken("DUMMY", 18);
        await spoke2.initReserve(dummy.address);
        await spoke2.initReserve(unconfigured.address);
        const spoke2ReserveId = await spoke2.tokenToReserveId(unconfigured.address);

        await expect(
            avalancheYieldAdapter.setAaveV4Market(unconfigured.address, spoke2.address, spoke2ReserveId)
        ).to.be.revertedWithCustomError(avalancheYieldAdapter, "InvalidMarketConfiguration");

        await avalancheYieldAdapter.setDefaultAaveV4Spoke(spoke2.address);
        await expect(
            avalancheYieldAdapter.setAaveV4Token(unconfigured.address)
        ).to.be.revertedWithCustomError(avalancheYieldAdapter, "InvalidMarketConfiguration");

        await avalancheYieldAdapter.withdrawPrincipalToPortfolio(unconfigured.address);
        await avalancheYieldAdapter.setAaveV4Market(unconfigured.address, spoke2.address, spoke2ReserveId);
        await avalancheYieldAdapter.rebalanceYield(UNCFG);

        const dummyHex = ethers.utils.hexZeroPad(dummy.address.toLowerCase(), 32);
        const uncfgHex = ethers.utils.hexZeroPad(unconfigured.address.toLowerCase(), 32);
        for (let slot = 0; slot < 20; slot++) {
            const baseSlot = ethers.utils.keccak256(ethers.utils.hexZeroPad(ethers.utils.hexlify(slot), 32));
            const val = await ethers.provider.getStorageAt(spoke2.address, baseSlot);
            if (val.toLowerCase() === dummyHex) {
                await ethers.provider.send("hardhat_setStorageAt", [spoke2.address, baseSlot, uncfgHex]);
                break;
            }
        }

        await expect(
            avalancheYieldAdapter.setAaveV4Market(unconfigured.address, spoke2.address, 0)
        ).to.be.revertedWithCustomError(avalancheYieldAdapter, "InvalidMarketConfiguration");
        await expect(
            avalancheYieldAdapter.setAaveV4Token(unconfigured.address)
        ).to.be.revertedWithCustomError(avalancheYieldAdapter, "InvalidMarketConfiguration");

        await avalancheYieldAdapter.withdrawPrincipalToPortfolio(unconfigured.address);
        expect(await spoke2.getUserSuppliedAssets(spoke2ReserveId, avalancheYieldAdapter.address)).to.equal(0);

        const probeHex = ethers.utils.hexZeroPad(Utils.toWei("123456789").toHexString(), 32);
        let principalSlot = -1;
        for (let slot = 0; slot <= 320; slot++) {
            const candidate = ethers.utils.solidityKeccak256(["uint256", "uint256"], [unconfigured.address, slot]);
            const orig = await ethers.provider.getStorageAt(avalancheYieldAdapter.address, candidate);
            await ethers.provider.send("hardhat_setStorageAt", [avalancheYieldAdapter.address, candidate, probeHex]);
            if ((await avalancheYieldAdapter.principalStaked(unconfigured.address)).eq(Utils.toWei("123456789"))) {
                principalSlot = slot;
                await ethers.provider.send("hardhat_setStorageAt", [avalancheYieldAdapter.address, candidate, orig]);
                break;
            }
            await ethers.provider.send("hardhat_setStorageAt", [avalancheYieldAdapter.address, candidate, orig]);
        }
        expect(principalSlot).to.be.gte(0);

        await ethers.provider.send("hardhat_impersonateAccount", [portfolioMain.address]);
        const pmSigner = await ethers.getSigner(portfolioMain.address);
        await f.setHardhatBalance(pmSigner, Utils.toWei("5"));

        const uncfgPrincipalKey = ethers.utils.solidityKeccak256(["uint256", "uint256"], [unconfigured.address, principalSlot]);
        await ethers.provider.send("hardhat_setStorageAt", [
            avalancheYieldAdapter.address,
            uncfgPrincipalKey,
            ethers.utils.hexZeroPad(Utils.toWei("1").toHexString(), 32),
        ]);

        await expect(
            avalancheYieldAdapter.connect(pmSigner).onWithdraw(unconfigured.address, Utils.toWei("1"))
        ).to.not.emit(avalancheYieldAdapter, "Withdrawn");
        expect(await avalancheYieldAdapter.principalStaked(unconfigured.address)).to.equal(0);

        await avalancheYieldAdapter.disableTokenRoute(unconfigured.address);
        await avalancheYieldAdapter.setDefaultAaveV4Spoke(mockAaveV4Spoke.address);

        // Bidirectional AVAX <-> WAVAX shared-reserve alias checks
        const wavax = await f.deployMockWrappedToken("WAVAX", 18);
        await mockAaveV4Spoke.initReserve(wavax.address);
        await spoke2.initReserve(wavax.address);
        const spoke2WavaxReserveId = await spoke2.tokenToReserveId(wavax.address);

        await avalancheYieldAdapter.setWavax(wavax.address);
        await avalancheYieldAdapter.setAaveV4Token(ethers.constants.AddressZero);
        await expect(
            avalancheYieldAdapter.setAaveV4Token(wavax.address)
        ).to.be.revertedWithCustomError(avalancheYieldAdapter, "InvalidMarketConfiguration");

        await avalancheYieldAdapter.setAaveV4Market(wavax.address, spoke2.address, spoke2WavaxReserveId);

        await avalancheYieldAdapter.disableTokenRoute(ethers.constants.AddressZero);
        await avalancheYieldAdapter.setAaveV4Token(wavax.address);
        await expect(
            avalancheYieldAdapter.setAaveV4Token(ethers.constants.AddressZero)
        ).to.be.revertedWithCustomError(avalancheYieldAdapter, "InvalidMarketConfiguration");
        await avalancheYieldAdapter.disableTokenRoute(wavax.address);

        // Attempting to clear or change wavax while native AVAX (address(0)) is routed to Aave V4 (or V3)
        // is now blocked directly on-chain by setWavax (`InvalidMarketConfiguration`)!
        await avalancheYieldAdapter.setAaveV4Token(ethers.constants.AddressZero);
        await f.depositNative(portfolioMain, trader1, "10");
        await expect(
            avalancheYieldAdapter.setWavax(ethers.constants.AddressZero)
        ).to.be.revertedWithCustomError(avalancheYieldAdapter, "InvalidMarketConfiguration");

        await avalancheYieldAdapter.rebalanceYield(AVAX);
        debugLog("20.3 Supplied 8 AVAX via Aave V4 WAVAX -> staked:", fmt(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)));
        await expect(
            avalancheYieldAdapter.setWavax(ethers.constants.AddressZero)
        ).to.be.revertedWithCustomError(avalancheYieldAdapter, "InvalidMarketConfiguration");

        await avalancheYieldAdapter.withdrawPrincipalToPortfolio(ethers.constants.AddressZero);
        expect(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)).to.equal(0);
        await avalancheYieldAdapter.disableTokenRoute(ethers.constants.AddressZero);
        await avalancheYieldAdapter.setWavax(ethers.constants.AddressZero);
        expect(await avalancheYieldAdapter.wavax()).to.equal(ethers.constants.AddressZero);

        await ethers.provider.send("hardhat_stopImpersonatingAccount", [portfolioMain.address]);
        debugLog("20.4 Verified on-chain setWavax active-route guard & native unwind");
    });

    it("Should support Tri-Venue routing on Avalanche C-Chain (BENQI + Aave V3 + Aave V4), native AVAX <-> WAVAX on Aave V3, alias protection, and dual reward controllers", async () => {
        debugLog("\n=== [Test 21] Tri-Venue Avalanche Routing (BENQI + Aave V3 + Aave V4) ===");
        const wavax = await f.deployMockWrappedToken("WAVAX", 18);
        const usdc = await f.deployMockToken("USDC", 6);
        const usdt = await f.deployMockToken("USDT", 6);
        const USDC = Utils.fromUtf8("USDC");
        const USDT = Utils.fromUtf8("USDT");

        await f.addToken(portfolioMain, portfolioSub, usdc, 0.5);
        await f.addToken(portfolioMain, portfolioSub, usdt, 0.5);

        // 1. Route USDC -> Aave V3 (Venue.AAVE_V3 = 1), USDT -> Aave V4 (Venue.AAVE_V4 = 2), while AVAX is on BENQI (Venue.BENQI = 3)
        const aAvaUsdcAddr = await f.addAvalancheAaveV3Market(
            portfolioMain,
            avalancheYieldAdapter,
            mockAaveV3Pool,
            usdc,
            "Aave Avalanche USDC",
            "aAvaUSDC",
            8000
        );
        const usdtReserveId = await f.addAvalancheAaveV4Market(
            portfolioMain,
            avalancheYieldAdapter,
            mockAaveV4Spoke,
            usdt,
            8000
        );

        expect((await avalancheYieldAdapter.tokenRoutes(ethers.constants.AddressZero)).venue).to.equal(3); // BENQI
        expect((await avalancheYieldAdapter.tokenRoutes(usdc.address)).venue).to.equal(1); // AAVE_V3
        expect((await avalancheYieldAdapter.tokenRoutes(usdt.address)).venue).to.equal(2); // AAVE_V4
        expect(await avalancheYieldAdapter.isAToken(aAvaUsdcAddr)).to.be.true;

        // Protect Aave V3 aTokens against both sweepToken AND claimAndSweepBenqiRewards
        const qiToken = await f.deployMockToken("QI", 18);
        const MockComptrollerFactory = await ethers.getContractFactory("MockBenqiComptroller");
        const mockComptroller = await MockComptrollerFactory.deploy(qiToken.address);
        await avalancheYieldAdapter.setComptroller(mockComptroller.address);

        await expect(avalancheYieldAdapter.sweepToken(aAvaUsdcAddr, treasurySafe.address))
            .to.be.revertedWithCustomError(avalancheYieldAdapter, "InvalidMarketConfiguration");
        await expect(avalancheYieldAdapter.claimAndSweepBenqiRewards(aAvaUsdcAddr, treasurySafe.address))
            .to.be.revertedWithCustomError(avalancheYieldAdapter, "InvalidMarketConfiguration");

        // 2. Deposit & rebalance across all 3 venues simultaneously
        await f.depositNative(portfolioMain, trader1, "100");
        await usdc.mint(trader1.address, Utils.parseUnits("5000", 6));
        await usdt.mint(trader1.address, Utils.parseUnits("4000", 6));
        await f.depositToken(portfolioMain, trader1, usdc, 6, USDC, "5000");
        await f.depositToken(portfolioMain, trader1, usdt, 6, USDT, "4000");

        await avalancheYieldAdapter.rebalanceYield(AVAX);
        await avalancheYieldAdapter.rebalanceYield(USDC);
        await avalancheYieldAdapter.rebalanceYield(USDT);

        expect(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)).to.equal(Utils.toWei("80"));
        expect(await avalancheYieldAdapter.principalStaked(usdc.address)).to.equal(Utils.parseUnits("4000", 6));
        expect(await avalancheYieldAdapter.principalStaked(usdt.address)).to.equal(Utils.parseUnits("3200", 6));

        // 3. Accrue & harvest Aave V3 yield on USDC, plus claim Aave V3 liquidity mining incentives
        const usdcYield = Utils.parseUnits("25", 6);
        await usdc.mint(owner.address, usdcYield);
        await usdc.connect(owner).approve(mockAaveV3Pool.address, usdcYield);
        await mockAaveV3Pool.connect(owner).accrueYield(usdc.address, avalancheYieldAdapter.address, usdcYield);

        await avalancheYieldAdapter.harvestYield(USDC);
        expect(await portfolioMain.bridgeFeeCollected(USDC)).to.equal(usdcYield.sub(2));

        const MockRewardsFactory = await ethers.getContractFactory("MockAaveRewardsController");
        const mockRewards = await MockRewardsFactory.deploy();
        await avalancheYieldAdapter.setRewardsController(mockRewards.address);
        const avaxRewardToken = await f.deployMockToken("WAVAXR", 18);
        await avaxRewardToken.mint(mockRewards.address, Utils.toWei("9"));
        await mockRewards.setRewardBalance(avalancheYieldAdapter.address, avaxRewardToken.address, Utils.toWei("9"));
        await avalancheYieldAdapter.claimAndSweepRewards(treasurySafe.address);
        expect(await avaxRewardToken.balanceOf(treasurySafe.address)).to.equal(Utils.toWei("9"));

        // 4. Migrate native AVAX from BENQI qiAVAX -> Aave V3 (`aAvaWAVAX`) with auto-wrap/harvest/unwrap & alias guard!
        await avalancheYieldAdapter.withdrawPrincipalToPortfolio(ethers.constants.AddressZero);
        await mockAaveV3Pool.initReserve(wavax.address, "Aave Avalanche WAVAX", "aAvaWAVAX", 18);
        const aAvaWavaxAddr = (await mockAaveV3Pool.getReserveData(wavax.address)).aTokenAddress;

        await avalancheYieldAdapter.setWavax(wavax.address);
        await expect(avalancheYieldAdapter.setAaveV3Token(ethers.constants.AddressZero))
            .to.emit(avalancheYieldAdapter, "TokenRouteUpdated")
            .withArgs(ethers.constants.AddressZero, 1, aAvaWavaxAddr, 0);

        // Cannot alias WAVAX onto the same Aave V3 aAvaWAVAX reserve while native AVAX uses it, and cannot clear wavax
        await expect(avalancheYieldAdapter.setAaveV3Token(wavax.address))
            .to.be.revertedWithCustomError(avalancheYieldAdapter, "InvalidMarketConfiguration");
        await expect(avalancheYieldAdapter.setWavax(ethers.constants.AddressZero))
            .to.be.revertedWithCustomError(avalancheYieldAdapter, "InvalidMarketConfiguration");

        // Rebalance 80 native AVAX -> auto-wraps to WAVAX & supplies into Aave V3!
        await avalancheYieldAdapter.rebalanceYield(AVAX);
        expect(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)).to.equal(Utils.toWei("80"));
        expect(await avalancheYieldAdapter.getAvailableLiquidity(ethers.constants.AddressZero)).to.equal(Utils.toWei("80"));
        expect(await wavax.balanceOf(avalancheYieldAdapter.address)).to.equal(0);

        // Accrue 3 WAVAX yield on Aave V3 -> harvestYield auto-unwraps WAVAX -> native AVAX into bridgeFeeCollected[AVAX]!
        await wavax.connect(owner).deposit({ value: Utils.toWei("3") });
        await wavax.connect(owner).approve(mockAaveV3Pool.address, Utils.toWei("3"));
        await mockAaveV3Pool.connect(owner).accrueYield(wavax.address, avalancheYieldAdapter.address, Utils.toWei("3"));
        await avalancheYieldAdapter.harvestYield(AVAX);
        expect(await portfolioMain.bridgeFeeCollected(AVAX)).to.equal(Utils.toWei("3").sub(2));

        // Shortfall withdrawal of 50 native AVAX (> 20 idle) auto-unwraps 30 WAVAX from Aave V3 -> native AVAX!
        await f.withdrawToken(portfolioSub, trader1, AVAX, 18, "50");
        expect(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)).to.equal(Utils.toWei("50"));
        expect(await wavax.balanceOf(avalancheYieldAdapter.address)).to.equal(0);
        expect(usdtReserveId).to.be.gte(0);
        debugLog("21.1 Tri-Venue BENQI + Aave V3 + Aave V4 + native AVAX->Aave V3 auto-wrap/unwrap verified");
    });
});
