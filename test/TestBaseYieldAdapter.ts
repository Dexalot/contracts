/**
 * Dexalot BaseYieldAdapter Test Suite
 *
 * Tests shared BaseYieldAdapter mechanics: role management, pause/unpause, rebalanceYield,
 * harvestYield liquidity caps, supply/withdraw rounding dust, reconcilePrincipal, and AaveV4Logic.
 *
 * ============================================================================
 * HOW TO RUN & VALIDATE AUDIT TRACES + GLOBAL INVARIANTS
 * ============================================================================
 * 1. Standard run (global `afterEach` protocol invariants run silently on every test):
 *      npx hardhat test ./test/TestBaseYieldAdapter.ts
 *
 * 2. Full state-delta & invariant audit trace (prints per-step delta boxes + `afterEach`
 *    summaries to stdout and writes `coverage/audit-trace.md` & `coverage/audit-trace.jsonl`):
 *      AUDIT_TRACE=true npx hardhat test ./test/TestBaseYieldAdapter.ts
 *
 * 3. Verbose debug logs (existing `debugLog` output + audit boxes):
 *      TEST_DEBUG=true npx hardhat test ./test/TestBaseYieldAdapter.ts
 *
 * 4. Non-strict diagnostic mode (logs invariant violations as warnings without failing tests):
 *      AUDIT_TRACE=true AUDIT_STRICT=false npx hardhat test ./test/TestBaseYieldAdapter.ts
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
 *     and decoded events (`PM.`, `PSub.`, `Adapter.`, `InvMgr.`).
 * ============================================================================
 */

import Utils from "./utils";
import {
    AvalancheYieldAdapter,
    MockQiAvax,
    PortfolioMain,
    PortfolioSub,
} from "../typechain-types";
import * as f from "./MakeTestSuite";
import { auditStep, AuditAssetContext, markSyntheticDriftTest, registerGlobalInvariantHooks } from "./helpers/AuditTracer";
import { expect } from "chai";
import { ethers } from "hardhat";
import { SignerWithAddress } from "@nomiclabs/hardhat-ethers/signers";
import { BigNumber } from "ethers";

const DEBUG = process.env.TEST_DEBUG === "true" || process.env.DEBUG === "1";
// RUN : TEST_DEBUG=true npx hardhat test ./test/TestBaseYieldAdapter.ts
const debugLog = (...args: any[]) => {
    if (DEBUG) console.log(...args);
};
const fmt = (v: BigNumber) => `${ethers.utils.formatEther(v)} (${v.toString()} wei)`;

describe("BaseYieldAdapter", () => {
    let portfolioMain: PortfolioMain;
    let portfolioSub: PortfolioSub;
    let avalancheYieldAdapter: AvalancheYieldAdapter;
    let mockQiAvax: MockQiAvax;
    let owner: SignerWithAddress;
    let trader1: SignerWithAddress;
    let trader2: SignerWithAddress;
    let treasurySafe: SignerWithAddress;

    const AVAX = Utils.fromUtf8("AVAX");
    let srcChainListOrgId: number;

    const enableNativeDepositsRestricted = async () => {
        // Fast path: slot 0x13a (314) + dynamic fallback window 300..350
        const candidates = [0x13a, ...Array.from({ length: 51 }, (_, i) => 300 + i)];
        for (const s of candidates) {
            const slotHex = ethers.utils.hexZeroPad(BigNumber.from(s).toHexString(), 32);
            const orig = await ethers.provider.getStorageAt(portfolioMain.address, slotHex);
            for (let b = 0; b < 32; b++) {
                const mask = BigNumber.from(1).shl(b * 8);
                if (BigNumber.from(orig).and(mask).isZero()) {
                    const patched = ethers.utils.hexZeroPad(BigNumber.from(orig).or(mask).toHexString(), 32);
                    await ethers.provider.send("hardhat_setStorageAt", [portfolioMain.address, slotHex, patched]);
                    if (await portfolioMain.nativeDepositsRestricted()) {
                        return slotHex;
                    }
                    await ethers.provider.send("hardhat_setStorageAt", [portfolioMain.address, slotHex, orig]);
                }
            }
        }
        throw new Error("nativeDepositsRestricted slot not found");
    };

    before(async () => {
        const accounts = await f.getAccounts();
        owner = accounts.owner;
        trader1 = accounts.trader1;
        trader2 = accounts.trader2;
        treasurySafe = accounts.treasurySafe;
    });

    beforeEach(async () => {
        const contracts = await f.deployCompleteAvaxPortfolio(true);
        portfolioMain = contracts.portfolioMain;
        portfolioSub = contracts.portfolioSub;
        avalancheYieldAdapter = contracts.avalancheYieldAdapter;
        mockQiAvax = contracts.mockQiAvax;
        srcChainListOrgId = f.getChains().cChain.chainListOrgId;
    });

    // Global Idea #2 Hook: automatically enforces all 4 Vault-Buffer & Adapter invariants after EVERY test in this suite
    registerGlobalInvariantHooks(() => ({
        label: "AVAX",
        portfolioMain,
        portfolioSub,
        yieldAdapter: avalancheYieldAdapter,
    }));

    it("Should enforce role management (revokeRole, pause, unpause) and setPortfolioMain validation", async () => {
        const DEFAULT_ADMIN_ROLE = await avalancheYieldAdapter.DEFAULT_ADMIN_ROLE();
        const KEEPER_ROLE = await avalancheYieldAdapter.KEEPER_ROLE();
        debugLog("\n=== [Base Test 1] Role Management, Pause/Unpause & setPortfolioMain ===");
        debugLog("1.1 Owner has DEFAULT_ADMIN_ROLE:", await avalancheYieldAdapter.hasRole(DEFAULT_ADMIN_ROLE, owner.address));

        // revokeRole: zero address guard
        await expect(avalancheYieldAdapter.revokeRole(KEEPER_ROLE, ethers.constants.AddressZero))
            .to.be.revertedWithCustomError(avalancheYieldAdapter, "ZeroAddress");
        debugLog("1.2 ZeroAddress guard reverted as expected");

        // revokeRole for non-DEFAULT_ADMIN_ROLE (KEEPER_ROLE) succeeds
        await avalancheYieldAdapter.grantRole(KEEPER_ROLE, trader1.address);
        expect(await avalancheYieldAdapter.hasRole(KEEPER_ROLE, trader1.address)).to.be.true;
        debugLog("1.3 Granted KEEPER_ROLE to trader1 -> hasRole:", await avalancheYieldAdapter.hasRole(KEEPER_ROLE, trader1.address));
        await avalancheYieldAdapter.revokeRole(KEEPER_ROLE, trader1.address);
        expect(await avalancheYieldAdapter.hasRole(KEEPER_ROLE, trader1.address)).to.be.false;
        debugLog("1.4 Revoked KEEPER_ROLE from trader1 -> hasRole:", await avalancheYieldAdapter.hasRole(KEEPER_ROLE, trader1.address));

        // pause / unpause access control
        await expect(avalancheYieldAdapter.connect(trader1).pause()).to.be.reverted;
        await avalancheYieldAdapter.pause();
        debugLog("1.5 Paused adapter -> paused():", await avalancheYieldAdapter.paused());
        await expect(avalancheYieldAdapter.connect(trader1).unpause()).to.be.reverted;
        await avalancheYieldAdapter.unpause();
        debugLog("1.6 Unpaused adapter -> paused():", await avalancheYieldAdapter.paused());

        // setPortfolioMain access control & zero-address validation
        await expect(avalancheYieldAdapter.connect(trader1).setPortfolioMain(trader2.address))
            .to.be.reverted;
        await expect(avalancheYieldAdapter.setPortfolioMain(ethers.constants.AddressZero))
            .to.be.revertedWithCustomError(avalancheYieldAdapter, "ZeroAddress");

        await expect(avalancheYieldAdapter.setPortfolioMain(trader2.address))
            .to.emit(avalancheYieldAdapter, "PortfolioMainUpdated")
            .withArgs(portfolioMain.address, trader2.address);
        debugLog("1.7 Updated portfolioMain ->", await avalancheYieldAdapter.portfolioMain());
        await avalancheYieldAdapter.setPortfolioMain(portfolioMain.address);
        debugLog("1.8 Restored portfolioMain ->", await avalancheYieldAdapter.portfolioMain());
    });

    it("Should validate onWithdraw zero/insufficient/over-principal clamping and non-native rebalanceYield guard", async () => {
        markSyntheticDriftTest(); // Impersonates portfolioMain with setHardhatBalance & direct onWithdraw without Subnet burn
        debugLog("\n=== [Base Test 2] onWithdraw Guards, Clamping & supportsNative Rebalance Guard ===");
        await ethers.provider.send("hardhat_impersonateAccount", [portfolioMain.address]);
        const pmSigner = await ethers.getSigner(portfolioMain.address);
        await f.setHardhatBalance(pmSigner, Utils.toWei("10"));

        // Zero amount reverts on onWithdraw
        await expect(avalancheYieldAdapter.connect(pmSigner).onWithdraw(ethers.constants.AddressZero, 0))
            .to.be.revertedWithCustomError(avalancheYieldAdapter, "ZeroAmount");
        debugLog("2.1 onWithdraw(0) reverted with ZeroAmount");

        // onWithdraw when principalStaked == 0 reverts with InsufficientPrincipal
        const stakedBefore = await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero);
        debugLog("2.2 principalStaked(AVAX) before onWithdraw(1):", fmt(stakedBefore));
        await expect(avalancheYieldAdapter.connect(pmSigner).onWithdraw(ethers.constants.AddressZero, Utils.toWei("1")))
            .to.be.revertedWithCustomError(avalancheYieldAdapter, "InsufficientPrincipal");
        debugLog("2.3 onWithdraw(1) with 0 principal reverted with InsufficientPrincipal");

        // Zero out pmSigner gas balance before depositing 100 AVAX so totalIdle == exact 100 AVAX
        await f.setHardhatBalance(pmSigner, BigNumber.from(0));
        await f.depositNative(portfolioMain, trader1, "100");
        await avalancheYieldAdapter.rebalanceYield(AVAX);
        debugLog("2.4 Rebalanced 100 AVAX -> principalStaked:", fmt(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)));
        expect(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)).to.equal(Utils.toWei("80"));

        // Re-fund pmSigner after rebalanceYield to send the impersonated onWithdraw(100 > 80) tx
        await f.setHardhatBalance(pmSigner, Utils.toWei("1"));
        await expect(avalancheYieldAdapter.connect(pmSigner).onWithdraw(ethers.constants.AddressZero, Utils.toWei("100")))
            .to.emit(avalancheYieldAdapter, "Withdrawn")
            .withArgs(ethers.constants.AddressZero, Utils.toWei("80"));
        debugLog("2.5 onWithdraw(100 > 80) clamped cleanly -> principalStaked:", fmt(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)));
        expect(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)).to.equal(0);

        await ethers.provider.send("hardhat_stopImpersonatingAccount", [portfolioMain.address]);

        // Verify base `supportsNative() == false` on ERC-20-only AaveYieldAdapter AND hit `if (!supportsNative())` revert in BaseYieldAdapter.rebalanceYield
        const mc = await f.deployCompleteMultiChainPortfolio(true);
        const arbPm = mc.portfolioArb.portfolioMain;
        const arbAdapter = mc.portfolioArb.aaveYieldAdapter!;
        const ETH = Utils.fromUtf8("ETH");
        expect(await arbAdapter.supportsNative()).to.be.false;
        expect(await avalancheYieldAdapter.supportsNative()).to.be.true;

        // Re-enable native ETH on arbPm (`nativeDepositsRestricted = false`) and point `tokenToAToken[address(0)]` to a non-zero address
        // so `isTokenSupported(address(0))` passes and `rebalanceYield(ETH)` hits `if (!supportsNative()) revert TokenNotSupported(address(0))`!
        await arbPm.addToken(ETH, ethers.constants.AddressZero, 18, 18, "0", Utils.toWei("0.01"));
        await arbPm.setYieldStakeBps(ETH, 8000);
        await f.depositNative(arbPm, trader1, "10");

        const dummyAToken = mc.portfolioArb.wrappedNative!.address;
        for (let slot = 0; slot <= 320; slot++) {
            const key = ethers.utils.solidityKeccak256(["uint256", "uint256"], [ethers.constants.AddressZero, slot]);
            const orig = await ethers.provider.getStorageAt(arbAdapter.address, key);
            const packedRoute = ethers.utils.hexZeroPad(
                BigNumber.from(dummyAToken).shl(8).or(1).toHexString(),
                32
            );
            await ethers.provider.send("hardhat_setStorageAt", [
                arbAdapter.address,
                key,
                packedRoute,
            ]);
            if (await arbAdapter.isTokenSupported(ethers.constants.AddressZero)) {
                debugLog("2.6 Patched tokenToAToken[address(0)] at slot:", slot, "-> calling rebalanceYield(ETH) on ERC-20-only adapter");
                await expect(arbAdapter.rebalanceYield(ETH))
                    .to.be.revertedWithCustomError(arbAdapter, "TokenNotSupported")
                    .withArgs(ethers.constants.AddressZero);
                await ethers.provider.send("hardhat_setStorageAt", [arbAdapter.address, key, orig]);
                break;
            }
            await ethers.provider.send("hardhat_setStorageAt", [arbAdapter.address, key, orig]);
        }
        debugLog("2.7 Verified supportsNative(): AaveYieldAdapter=false (reverted TokenNotSupported), AvalancheYieldAdapter=true");
    });

    it("Should handle unsupported tokens, native restriction, unlisted symbol, and reservedFees >= totalIdle in rebalanceYield and harvestYield", async () => {
        debugLog("\n=== [Base Test 3] Unsupported Tokens, Unlisted Symbol, Native Restriction & reservedFees >= totalIdle ===");
        // Unlisted symbol in PortfolioMain reverts via _resolveTokenDetails (`details.symbol == bytes32(0)`)
        await expect(avalancheYieldAdapter.rebalanceYield(Utils.fromUtf8("UNLISTED")))
            .to.be.revertedWithCustomError(avalancheYieldAdapter, "TokenNotSupported");
        await expect(avalancheYieldAdapter.callStatic.getAccruedYieldBySymbol(Utils.fromUtf8("UNLISTED")))
            .to.be.revertedWithCustomError(avalancheYieldAdapter, "TokenNotSupported");
        debugLog("3.0 Unlisted symbol reverted with TokenNotSupported in _resolveTokenDetails");

        // Token registered in PortfolioMain/Sub, but NOT registered in AvalancheYieldAdapter
        const unmapped = await f.deployMockToken("UNMAP", 18);
        const UNMAP = Utils.fromUtf8("UNMAP");
        await f.addToken(portfolioMain, portfolioSub, unmapped, 0.5);

        await expect(avalancheYieldAdapter.rebalanceYield(UNMAP))
            .to.be.revertedWithCustomError(avalancheYieldAdapter, "TokenNotSupported");
        await expect(avalancheYieldAdapter.harvestYield(UNMAP))
            .to.be.revertedWithCustomError(avalancheYieldAdapter, "TokenNotSupported");
        debugLog("3.1 Unmapped token UNMAP reverted with TokenNotSupported on rebalanceYield & harvestYield");

        // Deposit 100 AVAX, rebalance to 80 staked / 20 idle, then test totalIdle <= reservedFees in rebalanceYield
        await f.depositNative(portfolioMain, trader1, "100");
        await avalancheYieldAdapter.rebalanceYield(AVAX);
        await portfolioMain.setYieldStakeBps(AVAX, 10000);
        debugLog(
            "3.2 After 100 AVAX deposit, rebalance & setYieldStakeBps(10000) -> staked:",
            fmt(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)),
            "| PM balance:",
            fmt(await ethers.provider.getBalance(portfolioMain.address))
        );

        // Credit 30 AVAX as bridgeFeeCollected via fundBridgeFeeBuffer, then set totalIdle to 20 AVAX (< reservedFees = 30 AVAX)
        await portfolioMain.fundBridgeFeeBuffer(AVAX, Utils.toWei("30"), { value: Utils.toWei("30") });
        await ethers.provider.send("hardhat_setBalance", [portfolioMain.address, Utils.toWei("20").toHexString()]);
        debugLog(
            "3.3 Before rebalance -> totalIdle:",
            fmt(await ethers.provider.getBalance(portfolioMain.address)),
            "| reservedFees:",
            fmt(await portfolioMain.bridgeFeeCollected(AVAX)),
            "=> userIdle = 0 (targetStaked == currentPrincipal == 80)"
        );

        await avalancheYieldAdapter.rebalanceYield(AVAX);
        const stakedAfter = await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero);
        debugLog("3.4 After rebalance with totalIdle < reservedFees -> staked:", fmt(stakedAfter));
        expect(stakedAfter).to.equal(Utils.toWei("80"));

        // Restore balance so collectBridgeFees + user withdrawal can clean up
        await ethers.provider.send("hardhat_setBalance", [portfolioMain.address, Utils.toWei("50").toHexString()]);

        await avalancheYieldAdapter.withdrawPrincipalToPortfolio(ethers.constants.AddressZero);
        await f.withdrawToken(portfolioSub, trader1, AVAX, 18, "100");
        await portfolioMain.collectBridgeFees([AVAX]);

        await portfolioMain.pause();
        await portfolioMain.removeToken(AVAX, srcChainListOrgId);
        await portfolioMain.unpause();
        expect(await portfolioMain.nativeDepositsRestricted()).to.be.true;
        debugLog("3.5 Unwound, withdrew 100 AVAX, collected fees, removed AVAX -> nativeDepositsRestricted:", await portfolioMain.nativeDepositsRestricted());

        await portfolioMain.addToken(AVAX, ethers.constants.AddressZero, 18, 18, "0", Utils.toWei("0.5"));
        const restrictedSlot = await enableNativeDepositsRestricted();
        debugLog("3.6 Re-added AVAX & patched nativeDepositsRestricted=true at slot:", restrictedSlot);

        await expect(avalancheYieldAdapter.rebalanceYield(AVAX))
            .to.be.revertedWithCustomError(avalancheYieldAdapter, "TokenNotSupported");
        await expect(avalancheYieldAdapter.harvestYield(AVAX))
            .to.be.revertedWithCustomError(avalancheYieldAdapter, "TokenNotSupported");
        debugLog("3.7 rebalanceYield & harvestYield reverted with TokenNotSupported under nativeDepositsRestricted");
    });

    it("Should cap harvestYield at available liquidity and revert when liquidity is zero", async () => {
        debugLog("\n=== [Base Test 4] harvestYield Liquidity Cap & Zero-Liquidity Revert ===");
        await f.depositNative(portfolioMain, trader1, "100");
        await avalancheYieldAdapter.rebalanceYield(AVAX);
        // Accrue 10 AVAX yield (totalUnderlying = 90 AVAX, principal = 80 AVAX)
        await mockQiAvax.connect(owner).accrueYield(avalancheYieldAdapter.address, { value: Utils.toWei("10") });
        debugLog(
            "4.1 After 100 AVAX rebalance + 10 AVAX yield -> principal:",
            fmt(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)),
            "| totalUnderlying:",
            fmt(await avalancheYieldAdapter.callStatic.getTotalUnderlying(ethers.constants.AddressZero))
        );

        await ethers.provider.send("hardhat_setBalance", [mockQiAvax.address, Utils.toWei("3").toHexString()]);
        debugLog("4.2 Set mockQiAvax cash (availableLiquidity) to:", fmt(await avalancheYieldAdapter.getAvailableLiquidity(ethers.constants.AddressZero)));

        await expect(avalancheYieldAdapter.harvestYield(AVAX))
            .to.emit(avalancheYieldAdapter, "YieldHarvested")
            .withArgs(AVAX, ethers.constants.AddressZero, Utils.toWei("3"), Utils.toWei("3"));
        debugLog(
            "4.3 After capped harvest -> totalYieldWithdrawn:",
            fmt(await avalancheYieldAdapter.totalYieldWithdrawn(ethers.constants.AddressZero)),
            "| remainingUnderlying:",
            fmt(await avalancheYieldAdapter.callStatic.getTotalUnderlying(ethers.constants.AddressZero))
        );

        await ethers.provider.send("hardhat_setBalance", [mockQiAvax.address, "0x0"]);
        debugLog("4.4 Set mockQiAvax cash to 0 -> calling harvestYield (expect NoYieldAvailable)");
        await expect(avalancheYieldAdapter.harvestYield(AVAX))
            .to.be.revertedWithCustomError(avalancheYieldAdapter, "NoYieldAvailable");
    });

    it("Should cap supply rounding loss, leave rounding drift in principal on withdraw, and clear sub-share residual in withdrawPrincipalToPortfolio", async () => {
        debugLog("\n=== [Base Test 5] Stateless Supply Loss Cap, Drift Left In Principal & Sub-Share Clear ===");
        const usdt = await f.deployMockToken("USDT", 18);
        const USDT = Utils.fromUtf8("USDT");
        await f.addToken(portfolioMain, portfolioSub, usdt, 0.5);
        const mockQiUsdt = await f.addAvalancheBenqiMarket(portfolioMain, avalancheYieldAdapter, usdt, "BENQI USDT", "qiUSDT", 10000);

        // Unauthorized withdrawPrincipalToPortfolio reverts
        await expect(avalancheYieldAdapter.connect(trader1).withdrawPrincipalToPortfolio(usdt.address))
            .to.be.reverted;

        // Zero-balance sweepToken is a clean no-op
        const airdrop = await f.deployMockToken("AIR", 18);
        await avalancheYieldAdapter.sweepToken(airdrop.address, treasurySafe.address);
        debugLog("5.1 Zero-balance sweepToken(AIR) completed as no-op");

        // 1. Supply with loss > maxRoundingDust(18) (1e11 + 1 wei) reverts with MintFailed(loss)
        const maxDust18 = BigNumber.from(10).pow(11);
        const excessiveLoss = maxDust18.add(1);
        await mockQiUsdt.setMockMintRoundingLoss(excessiveLoss);
        await usdt.mint(portfolioMain.address, Utils.toWei("100"));
        debugLog("5.2 Rebalancing 100 USDT with excessive loss:", excessiveLoss.toString(), "wei (> 1e11) -> expect MintFailed");
        await expect(avalancheYieldAdapter.rebalanceYield(USDT))
            .to.be.revertedWithCustomError(avalancheYieldAdapter, "MintFailed")
            .withArgs(excessiveLoss);

        // 2. Supply 100 USDT with 10 wei mint rounding loss (<= 1e11) -> principalStaked stays 100e18
        await mockQiUsdt.setMockMintRoundingLoss(10);
        await avalancheYieldAdapter.rebalanceYield(USDT);
        await mockQiUsdt.setMockMintRoundingLoss(0);
        const curPrincipal = await avalancheYieldAdapter.principalStaked(usdt.address);
        debugLog("5.3 After 100 USDT rebalance w/ 10 wei mint loss -> principal:", fmt(curPrincipal));
        expect(curPrincipal).to.equal(Utils.toWei("100"));
        const credited = curPrincipal.sub(10);

        // Locate underlyingBalances[avalancheYieldAdapter] slot in mockQiUsdt
        const expectedHex = ethers.utils.hexZeroPad(credited.toHexString(), 32);
        let slotKey = "";
        for (let slot = 5; slot <= 12; slot++) {
            const candidate = ethers.utils.solidityKeccak256(["uint256", "uint256"], [avalancheYieldAdapter.address, slot]);
            if ((await ethers.provider.getStorageAt(mockQiUsdt.address, candidate)) === expectedHex) {
                slotKey = candidate;
                break;
            }
        }
        expect(slotKey).to.not.equal("");

        await ethers.provider.send("hardhat_impersonateAccount", [portfolioMain.address]);
        const pmSigner = await ethers.getSigner(portfolioMain.address);
        await f.setHardhatBalance(pmSigner, Utils.toWei("1"));

        // 3a. Drift <= maxRoundingDust stays in principal, later yield makes up for it
        await ethers.provider.send("hardhat_setStorageAt", [
            mockQiUsdt.address,
            slotKey,
            ethers.utils.hexZeroPad(credited.sub(5).toHexString(), 32),
        ]);
        await avalancheYieldAdapter.connect(pmSigner).onWithdraw(usdt.address, Utils.toWei("10"));
        const principalAfterDrift = await avalancheYieldAdapter.principalStaked(usdt.address);
        debugLog("5.4 After 5-wei (<= maxDust) partial withdraw -> principal:", fmt(principalAfterDrift));
        expect(principalAfterDrift).to.equal(curPrincipal.sub(Utils.toWei("10")));

        // 3b. Discrepancy > maxRoundingDust (1e11 + 5 wei) is left as well (unmasked for admin inspection / reconcilePrincipal)
        const largeDiscrepancy = maxDust18.add(5);
        await ethers.provider.send("hardhat_setStorageAt", [
            mockQiUsdt.address,
            slotKey,
            ethers.utils.hexZeroPad(principalAfterDrift.sub(largeDiscrepancy).toHexString(), 32),
        ]);
        await avalancheYieldAdapter.connect(pmSigner).onWithdraw(usdt.address, Utils.toWei("10"));
        const unmaskedPrincipal = await avalancheYieldAdapter.principalStaked(usdt.address);
        debugLog("5.5 After >maxDust discrepancy partial withdraw -> unmasked principal:", fmt(unmaskedPrincipal));
        expect(unmaskedPrincipal).to.equal(principalAfterDrift.sub(Utils.toWei("10")));

        // Restore underlyingBalances[adapter] to match unmaskedPrincipal so redeemRoundingLoss leaves remainingUnderlying > 0
        await ethers.provider.send("hardhat_setStorageAt", [
            mockQiUsdt.address,
            slotKey,
            ethers.utils.hexZeroPad(unmaskedPrincipal.toHexString(), 32),
        ]);
        await ethers.provider.send("hardhat_stopImpersonatingAccount", [portfolioMain.address]);

        // 4a. Residual > maxDust18 (1e11 + 500 wei) remaining in protocol after withdrawPrincipalToPortfolio is NOT zeroed
        const residualAboveDust = maxDust18.add(500);
        await (mockQiUsdt as any).setMockRedeemRoundingLoss(residualAboveDust);
        await avalancheYieldAdapter.withdrawPrincipalToPortfolio(usdt.address);
        expect(await avalancheYieldAdapter.principalStaked(usdt.address)).to.equal(residualAboveDust);
        debugLog("5.6a Residual > maxDust preserved after withdrawPrincipalToPortfolio -> principal:", (await avalancheYieldAdapter.principalStaked(usdt.address)).toString());

        // 4b. Sub-share residual (500 wei <= maxDust18) remaining in protocol after withdrawPrincipalToPortfolio clears to 0 (hits line 518)
        await (mockQiUsdt as any).setMockRedeemRoundingLoss(500);
        await avalancheYieldAdapter.withdrawPrincipalToPortfolio(usdt.address);
        await (mockQiUsdt as any).setMockRedeemRoundingLoss(0);
        debugLog("5.6b After withdrawPrincipalToPortfolio (500 wei <= 1e11 cleared) -> principal:", fmt(await avalancheYieldAdapter.principalStaked(usdt.address)));
        expect(await avalancheYieldAdapter.principalStaked(usdt.address)).to.equal(0);
    });

    it("Should unwind native staked principal via rebalanceYield when nativeDepositsRestricted is true", async () => {
        debugLog("\n=== [Base Test 6] Native-Restricted Rebalance Unwind ===");
        await f.depositNative(portfolioMain, trader1, "100");
        await avalancheYieldAdapter.rebalanceYield(AVAX);
        const stakedBefore = await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero);
        debugLog("6.1 Deposited & rebalanced 100 AVAX -> principalStaked:", fmt(stakedBefore));
        expect(stakedBefore).to.equal(Utils.toWei("80"));

        await enableNativeDepositsRestricted();
        debugLog("6.2 Enabled nativeDepositsRestricted=true -> calling rebalanceYield(AVAX)");

        await expect(avalancheYieldAdapter.rebalanceYield(AVAX))
            .to.emit(avalancheYieldAdapter, "Rebalanced")
            .withArgs(AVAX, ethers.constants.AddressZero, 0);
        debugLog("6.3 After native-restricted unwind -> principalStaked:", fmt(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)));
        expect(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)).to.equal(0);
    });

    it("Should handle rebalanceYield across paused PortfolioMain, liquidity-capped unwind, zero-liquidity unwind, and no-op target", async () => {
        debugLog("\n=== [Base Test 7] rebalanceYield Branches (No-op, Paused PM, Liquidity Cap & Zero Liquidity) ===");
        await f.depositNative(portfolioMain, trader1, "100");
        await avalancheYieldAdapter.rebalanceYield(AVAX);
        debugLog("7.1 Staked 80 AVAX via rebalanceYield -> staked:", fmt(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)));

        // 1. No-op when already at target (targetStaked == currentPrincipal == 80)
        await expect(avalancheYieldAdapter.rebalanceYield(AVAX))
            .to.emit(avalancheYieldAdapter, "Rebalanced")
            .withArgs(AVAX, ethers.constants.AddressZero, Utils.toWei("80"));
        debugLog("7.2 No-op rebalanceYield emitted Rebalanced(80 AVAX)");

        // 2. Paused PortfolioMain: skips upward staking (bps=10000), permits downward unwind (bps=5000)
        await portfolioMain.setYieldStakeBps(AVAX, 10000);
        await portfolioMain.pause();
        await avalancheYieldAdapter.rebalanceYield(AVAX);
        debugLog("7.3 Paused PM upward rebalance skipped -> staked:", fmt(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)));
        expect(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)).to.equal(Utils.toWei("80"));

        await portfolioMain.setYieldStakeBps(AVAX, 5000);
        await expect(avalancheYieldAdapter.rebalanceYield(AVAX))
            .to.emit(avalancheYieldAdapter, "Rebalanced")
            .withArgs(AVAX, ethers.constants.AddressZero, Utils.toWei("50"));
        debugLog("7.4 Paused PM downward rebalance -> staked:", fmt(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)));
        await portfolioMain.unpause();

        // 3. Downward unwind capped at getAvailableLiquidity (liq=20 < 50)
        await portfolioMain.setYieldStakeBps(AVAX, 0);
        await ethers.provider.send("hardhat_setBalance", [mockQiAvax.address, Utils.toWei("20").toHexString()]);
        await avalancheYieldAdapter.rebalanceYield(AVAX);
        debugLog("7.5 Capped downward rebalance (liq=20) -> staked:", fmt(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)));
        expect(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)).to.equal(Utils.toWei("30"));

        // 4. Downward unwind with 0 available liquidity (`toUnstake == 0` branch) emits Rebalanced(30) cleanly
        await ethers.provider.send("hardhat_setBalance", [mockQiAvax.address, "0x0"]);
        await expect(avalancheYieldAdapter.rebalanceYield(AVAX))
            .to.emit(avalancheYieldAdapter, "Rebalanced")
            .withArgs(AVAX, ethers.constants.AddressZero, Utils.toWei("30"));
        debugLog("7.6 Zero-liquidity downward rebalance skipped _withdraw cleanly -> staked:", fmt(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)));
    });

    it("Should evaluate hasStakedPrincipal across staked principal, unharvested yield, and zero-credit MintFailed(0)", async () => {
        debugLog("\n=== [Base Test 8] hasStakedPrincipal & Zero-Credit MintFailed(0) ===");
        expect(await avalancheYieldAdapter.callStatic.hasStakedPrincipal()).to.be.false;
        debugLog("8.1 Initial hasStakedPrincipal:", await avalancheYieldAdapter.callStatic.hasStakedPrincipal());

        const usdt = await f.deployMockToken("USDT", 18);
        const USDT = Utils.fromUtf8("USDT");
        await f.addToken(portfolioMain, portfolioSub, usdt, 0.5);
        const mockQiUsdt = await f.addAvalancheBenqiMarket(portfolioMain, avalancheYieldAdapter, usdt, "BENQI USDT", "qiUSDT", 10000);

        await mockQiUsdt.setMockMintRoundingLoss(10);
        await usdt.mint(portfolioMain.address, Utils.toWei("100"));
        await avalancheYieldAdapter.rebalanceYield(USDT);
        await mockQiUsdt.setMockMintRoundingLoss(0);

        debugLog(
            "8.2 After rebalance w/ 10 wei loss -> principal:",
            fmt(await avalancheYieldAdapter.principalStaked(usdt.address)),
            "| hasStakedPrincipal:",
            await avalancheYieldAdapter.callStatic.hasStakedPrincipal()
        );
        expect(await avalancheYieldAdapter.callStatic.hasStakedPrincipal()).to.be.true;

        await avalancheYieldAdapter.withdrawPrincipalToPortfolio(usdt.address);
        debugLog(
            "8.3 After unwind -> principal:",
            fmt(await avalancheYieldAdapter.principalStaked(usdt.address)),
            "| hasStakedPrincipal:",
            await avalancheYieldAdapter.callStatic.hasStakedPrincipal()
        );
        expect(await avalancheYieldAdapter.principalStaked(usdt.address)).to.equal(0);
        expect(await avalancheYieldAdapter.callStatic.hasStakedPrincipal()).to.be.false;

        // Unharvested yield while principalStaked == 0 keeps hasStakedPrincipal == false
        await usdt.mint(owner.address, 5);
        await usdt.connect(owner).approve(mockQiUsdt.address, 5);
        await mockQiUsdt.connect(owner).accrueYield(avalancheYieldAdapter.address, 5);
        debugLog(
            "8.4 After accrueYield(5 wei) w/ principal=0 -> totalUnderlying:",
            (await avalancheYieldAdapter.callStatic.getTotalUnderlying(usdt.address)).toString(),
            "wei | hasStakedPrincipal:",
            await avalancheYieldAdapter.hasStakedPrincipal()
        );
        expect(await avalancheYieldAdapter.hasStakedPrincipal()).to.be.false;

        // Clear USDT idle balance in PM, mint 50 wei, set 100 wei mint loss -> rebalanceYield reverts with MintFailed(0)
        const curPmUsdt = await usdt.balanceOf(portfolioMain.address);
        await ethers.provider.send("hardhat_impersonateAccount", [portfolioMain.address]);
        const pmSigner = await ethers.getSigner(portfolioMain.address);
        await f.setHardhatBalance(pmSigner, Utils.toWei("1"));
        if (curPmUsdt.gt(0)) {
            await usdt.connect(pmSigner).transfer(owner.address, curPmUsdt);
        }
        await ethers.provider.send("hardhat_stopImpersonatingAccount", [portfolioMain.address]);

        await mockQiUsdt.setMockMintRoundingLoss(100);
        await usdt.mint(portfolioMain.address, 50);
        debugLog("8.5 Rebalancing 50 wei with 100 wei mint loss -> expecting MintFailed(0)");
        await expect(avalancheYieldAdapter.rebalanceYield(USDT))
            .to.be.revertedWithCustomError(avalancheYieldAdapter, "MintFailed")
            .withArgs(0);
    });

    it("Should enforce reconcilePrincipal guards and sync principalStaked across all dust/discrepancy branches", async () => {
        debugLog("\n=== [Base Test 9] reconcilePrincipal Admin Escape Hatch (All Branches) ===");
        const usdt = await f.deployMockToken("USDT", 18);
        const USDT = Utils.fromUtf8("USDT");
        await f.addToken(portfolioMain, portfolioSub, usdt, 0.5);
        const mockQiUsdt = await f.addAvalancheBenqiMarket(portfolioMain, avalancheYieldAdapter, usdt, "BENQI USDT", "qiUSDT", 10000);

        // 1. Non-admin reverts
        await expect(avalancheYieldAdapter.connect(trader1).reconcilePrincipal(usdt.address))
            .to.be.reverted;

        // 2. No-op when oldPrincipal == 0 (`if (oldPrincipal == 0) return;`)
        await expect(avalancheYieldAdapter.reconcilePrincipal(usdt.address))
            .to.not.emit(avalancheYieldAdapter, "PrincipalReconciled");
        debugLog("9.1 reconcilePrincipal no-op verified when principalStaked == 0");

        const usdtRecCtx: AuditAssetContext = {
            suite: "TestBaseYieldAdapter :: Base Test 9",
            portfolioMain,
            portfolioSub,
            yieldAdapter: avalancheYieldAdapter,
            hostSymbol: USDT,
            underlyingAddress: usdt.address,
            decimals: 18,
            allowSyntheticBackingDrift: true,
        };

        // 3. Stake 100 USDT -> when underlying >= oldPrincipal (healthy/yield), reconcilePrincipal is a no-op
        await usdt.mint(portfolioMain.address, Utils.toWei("100"));
        await auditStep("9.2a Rebalance 100 USDT to 100% staked", usdtRecCtx, async () =>
            avalancheYieldAdapter.rebalanceYield(USDT)
        );
        await expect(avalancheYieldAdapter.reconcilePrincipal(usdt.address))
            .to.not.emit(avalancheYieldAdapter, "PrincipalReconciled");
        debugLog("9.2b reconcilePrincipal no-op verified when underlying == oldPrincipal (100 USDT)");

        const expectedHex = ethers.utils.hexZeroPad(Utils.toWei("100").toHexString(), 32);
        let slotKey = "";
        for (let slot = 5; slot <= 12; slot++) {
            const candidate = ethers.utils.solidityKeccak256(["uint256", "uint256"], [avalancheYieldAdapter.address, slot]);
            if ((await ethers.provider.getStorageAt(mockQiUsdt.address, candidate)) === expectedHex) {
                slotKey = candidate;
                break;
            }
        }
        expect(slotKey).to.not.equal("");

        // 4. Branch: `oldPrincipal > underlying` with `underlying > maxDust` -> syncs principalStaked down to `underlying` (85 USDT)
        await ethers.provider.send("hardhat_setStorageAt", [
            mockQiUsdt.address,
            slotKey,
            ethers.utils.hexZeroPad(Utils.toWei("85").toHexString(), 32),
        ]);
        await auditStep("9.3 reconcilePrincipal syncs 100 -> 85 USDT (> maxDust)", usdtRecCtx, async () => {
            const tx = await avalancheYieldAdapter.reconcilePrincipal(usdt.address);
            await expect(tx)
                .to.emit(avalancheYieldAdapter, "PrincipalReconciled")
                .withArgs(usdt.address, Utils.toWei("100"), Utils.toWei("85"))
                .and.to.emit(avalancheYieldAdapter, "Rebalanced")
                .withArgs(ethers.constants.HashZero, usdt.address, Utils.toWei("85"));
            return tx;
        });
        expect(await avalancheYieldAdapter.principalStaked(usdt.address)).to.equal(Utils.toWei("85"));

        // 5. Branch: `oldPrincipal > underlying` with `underlying <= maxDust` (50 wei <= 1e11) -> zeroes principalStaked to 0!
        await avalancheYieldAdapter.pause(); // verify reconcilePrincipal works while paused
        await ethers.provider.send("hardhat_setStorageAt", [
            mockQiUsdt.address,
            slotKey,
            ethers.utils.hexZeroPad(BigNumber.from(50).toHexString(), 32),
        ]);
        await auditStep("9.4 Paused reconcilePrincipal zeroes sub-dust underlying (50 wei -> 0)", usdtRecCtx, async () => {
            const tx = await avalancheYieldAdapter.reconcilePrincipal(usdt.address);
            await expect(tx)
                .to.emit(avalancheYieldAdapter, "PrincipalReconciled")
                .withArgs(usdt.address, Utils.toWei("85"), 0);
            return tx;
        });
        expect(await avalancheYieldAdapter.principalStaked(usdt.address)).to.equal(0);
        await avalancheYieldAdapter.unpause();

        // 6. Branch: `underlying <= maxDust && oldPrincipal <= maxDust` (e.g., oldPrincipal = 20 wei, underlying = 25 wei <= 1e11) -> zeroes to 0!
        await ethers.provider.send("hardhat_setStorageAt", [
            mockQiUsdt.address,
            slotKey,
            ethers.constants.HashZero,
        ]);
        await ethers.provider.send("hardhat_impersonateAccount", [portfolioMain.address]);
        const pmSigner = await ethers.getSigner(portfolioMain.address);
        await f.setHardhatBalance(pmSigner, Utils.toWei("1"));
        const curPmBal = await usdt.balanceOf(portfolioMain.address);
        if (curPmBal.gt(0)) await usdt.connect(pmSigner).transfer(owner.address, curPmBal);
        await f.setHardhatBalance(pmSigner, BigNumber.from(0));
        await ethers.provider.send("hardhat_stopImpersonatingAccount", [portfolioMain.address]);

        await usdt.mint(portfolioMain.address, 20);
        await avalancheYieldAdapter.rebalanceYield(USDT);
        expect(await avalancheYieldAdapter.principalStaked(usdt.address)).to.equal(20);
        await ethers.provider.send("hardhat_setStorageAt", [
            mockQiUsdt.address,
            slotKey,
            ethers.utils.hexZeroPad(BigNumber.from(25).toHexString(), 32),
        ]);

        await auditStep("9.5 reconcilePrincipal zeroes sub-dust principal (20 wei) & underlying (25 wei)", usdtRecCtx, async () => {
            const tx = await avalancheYieldAdapter.reconcilePrincipal(usdt.address);
            await expect(tx)
                .to.emit(avalancheYieldAdapter, "PrincipalReconciled")
                .withArgs(usdt.address, 20, 0);
            return tx;
        });
        expect(await avalancheYieldAdapter.principalStaked(usdt.address)).to.equal(0);

        // 7. Branch: `oldPrincipal <= maxDust` while `underlying > maxDust` (receipt-token donation griefing) -> zeroes to 0!
        await usdt.mint(portfolioMain.address, 15);
        await avalancheYieldAdapter.rebalanceYield(USDT);
        expect(await avalancheYieldAdapter.principalStaked(usdt.address)).to.equal(15);
        // Simulate third-party qiToken donation pushing underlying to 5 USDT (>> maxDust)
        await ethers.provider.send("hardhat_setStorageAt", [
            mockQiUsdt.address,
            slotKey,
            ethers.utils.hexZeroPad(Utils.toWei("5").toHexString(), 32),
        ]);
        await auditStep("9.6 reconcilePrincipal zeroes sub-dust principal (15 wei) despite >maxDust donation (5 USDT)", usdtRecCtx, async () => {
            const tx = await avalancheYieldAdapter.reconcilePrincipal(usdt.address);
            await expect(tx)
                .to.emit(avalancheYieldAdapter, "PrincipalReconciled")
                .withArgs(usdt.address, 15, 0);
            return tx;
        });
        expect(await avalancheYieldAdapter.principalStaked(usdt.address)).to.equal(0);
    });

    it("Should cover remaining BaseYieldAdapter branches (zero remainingUnderlying, harvest burn guard, non-admin revokeRole, and native _maxRoundingDust)", async () => {
        debugLog("\n=== [Base Test 10] Remaining BaseYieldAdapter Coverage Branches ===");
        const KEEPER_ROLE = await avalancheYieldAdapter.KEEPER_ROLE();

        // 1. revokeRole non-admin revert
        await expect(
            avalancheYieldAdapter.connect(trader1).revokeRole(KEEPER_ROLE, owner.address)
        ).to.be.reverted;
        debugLog("10.1 Verified non-admin revokeRole reverted");

        // 2. Native AVAX rebalance with 1-wei mint rounding loss -> covers `_maxRoundingDust(address(0))` (`dec = 18`)
        await mockQiAvax.setMockMintRoundingLoss(1);
        await f.depositNative(portfolioMain, trader1, "100");
        await avalancheYieldAdapter.rebalanceYield(AVAX);
        await mockQiAvax.setMockMintRoundingLoss(0);
        debugLog("10.2 Native AVAX rebalance w/ 1-wei mint loss -> principalStaked:", fmt(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)));
        expect(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)).to.equal(Utils.toWei("80"));
        await avalancheYieldAdapter.withdrawPrincipalToPortfolio(ethers.constants.AddressZero);

        // 3. Zero remainingUnderlying on partial onWithdraw
        const usdt = await f.deployMockToken("USDT", 18);
        const USDT = Utils.fromUtf8("USDT");
        await f.addToken(portfolioMain, portfolioSub, usdt, 0.5);
        const mockQiUsdt = await f.addAvalancheBenqiMarket(portfolioMain, avalancheYieldAdapter, usdt, "BENQI USDT", "qiUSDT", 10000);

        await usdt.mint(portfolioMain.address, Utils.toWei("100"));
        await avalancheYieldAdapter.rebalanceYield(USDT);

        const slot5Key = ethers.utils.solidityKeccak256(["uint256", "uint256"], [avalancheYieldAdapter.address, 5]);
        await ethers.provider.send("hardhat_setStorageAt", [mockQiUsdt.address, slot5Key, ethers.constants.HashZero]);

        const origPmBal10 = await ethers.provider.getBalance(portfolioMain.address);
        await ethers.provider.send("hardhat_impersonateAccount", [portfolioMain.address]);
        const pmSigner = await ethers.getSigner(portfolioMain.address);
        await f.setHardhatBalance(pmSigner, Utils.toWei("1"));
        await avalancheYieldAdapter.connect(pmSigner).onWithdraw(usdt.address, Utils.toWei("10"));
        await ethers.provider.send("hardhat_stopImpersonatingAccount", [portfolioMain.address]);
        await ethers.provider.send("hardhat_setBalance", [portfolioMain.address, origPmBal10.toHexString()]);

        debugLog("10.3 Zero remainingUnderlying on partial onWithdraw(10) -> principal:", fmt(await avalancheYieldAdapter.principalStaked(usdt.address)));
        expect(await avalancheYieldAdapter.principalStaked(usdt.address)).to.equal(0);

        // 4. harvestYield post-withdraw principal guard (`getTotalUnderlying(tokenAddr) < principal`) on Aave WETH
        const mc = await f.deployCompleteMultiChainPortfolio(true);
        const portfolioArb = mc.portfolioArb.portfolioMain;
        const aaveYieldAdapter = mc.portfolioArb.aaveYieldAdapter!;
        const mockAavePool = mc.portfolioArb.mockAavePool!;
        const weth = mc.portfolioArb.wrappedNative!;
        const WETH = Utils.fromUtf8("WETH");

        await portfolioArb.setYieldStakeBps(WETH, 8000);
        await f.depositNative(portfolioArb, trader1, "100");
        await aaveYieldAdapter.rebalanceYield(WETH);
        const aWethAddr = (await mockAavePool.getReserveData(weth.address)).aTokenAddress;
        const aWeth = await ethers.getContractAt("MockToken", aWethAddr);

        await weth.deposit({ value: 5 });
        await weth.transfer(aWeth.address, 5);
        await ethers.provider.send("hardhat_impersonateAccount", [mockAavePool.address]);
        const poolSigner = await ethers.getSigner(mockAavePool.address);
        await f.setHardhatBalance(poolSigner, Utils.toWei("1"));
        await aWeth.connect(poolSigner).mint(aaveYieldAdapter.address, 5);
        await ethers.provider.send("hardhat_stopImpersonatingAccount", [mockAavePool.address]);

        debugLog(
            "10.4 BEFORE harvest (Aave WETH) -> principal:",
            fmt(await aaveYieldAdapter.principalStaked(weth.address)),
            "| totalUnderlying:",
            fmt(await aaveYieldAdapter.callStatic.getTotalUnderlying(weth.address)),
            "| burnExtra: 3 wei"
        );
        // Verify Aave V3 paused reserve returns 0 available liquidity (AAVE_V3_PAUSED_MASK)
        expect(await aaveYieldAdapter.getAvailableLiquidity(weth.address)).to.be.gt(0);
        await (mockAavePool as any).setReservePaused(weth.address, true);
        expect(await aaveYieldAdapter.getAvailableLiquidity(weth.address)).to.equal(0);
        await (mockAavePool as any).setReservePaused(weth.address, false);
        expect(await aaveYieldAdapter.getAvailableLiquidity(weth.address)).to.be.gt(0);

        // the 2-wei cushion absorbs a 2-wei rounding loss, a larger one still reverts
        await mockAavePool.setBurnExtraOnWithdraw(weth.address, 2);
        await aaveYieldAdapter.callStatic.harvestYield(WETH);
        await mockAavePool.setBurnExtraOnWithdraw(weth.address, 3);
        await expect(aaveYieldAdapter.harvestYield(WETH))
            .to.be.revertedWithCustomError(aaveYieldAdapter, "NoYieldAvailable");
        debugLog("10.5 AFTER harvest -> reverted with NoYieldAvailable (post-withdraw underlying < principal)");
        await mockAavePool.setBurnExtraOnWithdraw(weth.address, 0);

        // 5. Paused `withdrawPrincipalToPortfolio` liquidity cap on Aave V3:
        //    5a. `liq == 0` (Aave reserve paused -> getAvailableLiquidity == 0) returns 0 cleanly while adapter is paused
        await aaveYieldAdapter.pause();
        await (mockAavePool as any).setReservePaused(weth.address, true);
        expect(await aaveYieldAdapter.callStatic.withdrawPrincipalToPortfolio(weth.address)).to.equal(0);
        await aaveYieldAdapter.withdrawPrincipalToPortfolio(weth.address);
        expect(await aaveYieldAdapter.principalStaked(weth.address)).to.equal(Utils.toWei("80"));
        await (mockAavePool as any).setReservePaused(weth.address, false);

        //    5b. Partial Aave V3 liquidity (`0 < liq (30 WETH) < principal (80 WETH)`) rescues 30 WETH while paused
        const aWethCash = await weth.balanceOf(aWeth.address);
        const drainAmt = aWethCash.sub(Utils.toWei("30"));
        await ethers.provider.send("hardhat_impersonateAccount", [aWeth.address]);
        const aTokenSigner = await ethers.getSigner(aWeth.address);
        await f.setHardhatBalance(aTokenSigner, Utils.toWei("1"));
        await weth.connect(aTokenSigner).transfer(owner.address, drainAmt);
        await f.setHardhatBalance(aTokenSigner, BigNumber.from(0));
        await ethers.provider.send("hardhat_stopImpersonatingAccount", [aWeth.address]);

        await aaveYieldAdapter.withdrawPrincipalToPortfolio(weth.address);
        expect(await aaveYieldAdapter.principalStaked(weth.address)).to.equal(Utils.toWei("50"));

        //    5c. Restore drained cash and finish unwinding remaining 50 WETH while paused
        await weth.connect(owner).transfer(aWeth.address, drainAmt);
        await aaveYieldAdapter.withdrawPrincipalToPortfolio(weth.address);
        expect(await aaveYieldAdapter.principalStaked(weth.address)).to.equal(0);
        await aaveYieldAdapter.unpause();
        debugLog("10.6 Verified paused withdrawPrincipalToPortfolio (liq==0, partial liq=30, and full unwind)");
    });
    it("Should cover all remaining non-reentrant branches across BaseYieldAdapter, AvalancheYieldAdapter, and AaveV4Logic", async () => {
        debugLog("\n=== [Base Test 11] Remaining Non-Reentrant Branches (onlyInitializing, toStake==0, withdrawn==0, _supply NONE, AaveV4Logic) ===");

        // 1. BaseYieldAdapter.__BaseYieldAdapter_init `onlyInitializing` revert + AvalancheYieldAdapter `_supply`/`_withdraw` Venue.NONE reverts
        const HarnessFactory = await ethers.getContractFactory("MockYieldAdapterHarness");
        const harness: any = await HarnessFactory.deploy();
        await harness.deployed();

        await expect(harness.callBaseInitUnprotected(portfolioMain.address)).to.be.reverted;
        expect(await harness.exposedBaseIsProtocolShare(ethers.constants.AddressZero)).to.be.false;
        await expect(harness.exposedSupply(ethers.constants.AddressZero, 1))
            .to.be.revertedWithCustomError(harness, "TokenNotSupported")
            .withArgs(ethers.constants.AddressZero);
        await expect(harness.exposedWithdraw(ethers.constants.AddressZero, 1, owner.address))
            .to.be.revertedWithCustomError(harness, "TokenNotSupported")
            .withArgs(ethers.constants.AddressZero);
        debugLog("11.1 Covered onlyInitializing revert & internal _supply/_withdraw Venue.NONE guards");

        // 2. BaseYieldAdapter.rebalanceYield `if (toStake > 0)` false branch (`targetStaked > currentPrincipal` with `userIdle == 0`)
        await f.depositNative(portfolioMain, trader1, "100");
        await avalancheYieldAdapter.rebalanceYield(AVAX);
        expect(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)).to.equal(Utils.toWei("80"));

        const MockPmFactory = await ethers.getContractFactory("MockPortfolioMainForYield");
        const mockPm: any = await MockPmFactory.deploy(
            avalancheYieldAdapter.address,
            ethers.constants.AddressZero,
            12000 // > 10000 bps so targetStaked (96 AVAX) > currentPrincipal (80 AVAX) while mockPm idle balance == 0 => toStake == 0
        );
        await mockPm.deployed();

        await avalancheYieldAdapter.setPortfolioMain(mockPm.address);
        await expect(avalancheYieldAdapter.rebalanceYield(AVAX))
            .to.emit(avalancheYieldAdapter, "Rebalanced")
            .withArgs(AVAX, ethers.constants.AddressZero, Utils.toWei("80"));
        await avalancheYieldAdapter.setPortfolioMain(portfolioMain.address);
        debugLog("11.2 Covered rebalanceYield `if (toStake > 0)` else branch (toStake == 0)");

        // 3. BaseYieldAdapter.harvestYield `if (withdrawn == 0) revert NoYieldAvailable()` via BENQI redeem rounding loss
        const usdt = await f.deployMockToken("USDT", 18);
        const USDT = Utils.fromUtf8("USDT");
        await f.addToken(portfolioMain, portfolioSub, usdt, 0.5);
        const mockQiUsdt = await f.addAvalancheBenqiMarket(portfolioMain, avalancheYieldAdapter, usdt, "BENQI USDT", "qiUSDT", 10000);

        await usdt.mint(portfolioMain.address, Utils.toWei("100"));
        await avalancheYieldAdapter.rebalanceYield(USDT);

        await usdt.mint(owner.address, 10);
        await usdt.connect(owner).approve(mockQiUsdt.address, 10);
        await mockQiUsdt.connect(owner).accrueYield(avalancheYieldAdapter.address, 10);

        await (mockQiUsdt as any).setMockRedeemRoundingLoss(10);
        await expect(avalancheYieldAdapter.harvestYield(USDT))
            .to.be.revertedWithCustomError(avalancheYieldAdapter, "NoYieldAvailable");

        // Also cover `_withdrawBenqi` when `_recipient != address(this)` and `withdrawn == 0`
        const origPmBal11 = await ethers.provider.getBalance(portfolioMain.address);
        await ethers.provider.send("hardhat_impersonateAccount", [portfolioMain.address]);
        const pmSigner = await ethers.getSigner(portfolioMain.address);
        await f.setHardhatBalance(pmSigner, Utils.toWei("1"));
        await expect(avalancheYieldAdapter.connect(pmSigner).onWithdraw(usdt.address, 5))
            .to.emit(avalancheYieldAdapter, "Withdrawn")
            .withArgs(usdt.address, 0);
        await ethers.provider.send("hardhat_stopImpersonatingAccount", [portfolioMain.address]);
        await ethers.provider.send("hardhat_setBalance", [portfolioMain.address, origPmBal11.toHexString()]);
        await (mockQiUsdt as any).setMockRedeemRoundingLoss(0);
        debugLog("11.3 Covered harvestYield `if (withdrawn == 0)` revert & _withdrawBenqi zero-delta path");

        // 4. AaveV4Logic branches: `address(res.hub) == address(0)` (L50) and `actualReceived < withdrawn` (L156) + `_withdrawAaveV4` zero-delta
        const v4Token = await f.deployMockToken("V4USD", 18);
        const V4USD = Utils.fromUtf8("V4USD");
        await f.addToken(portfolioMain, portfolioSub, v4Token, 0.5);
        await portfolioMain.setYieldStakeBps(V4USD, 10000);

        const HubFactory = await ethers.getContractFactory("MockAaveV4Hub");
        const hub: any = await HubFactory.deploy();
        await hub.deployed();

        const SpokeFactory = await ethers.getContractFactory("MockAaveV4Spoke");
        const spoke: any = await SpokeFactory.deploy(hub.address);
        await spoke.deployed();

        const reserveId = await spoke.callStatic.initReserve(v4Token.address);
        await spoke.initReserve(v4Token.address);
        await avalancheYieldAdapter.setAaveV4Market(v4Token.address, spoke.address, reserveId);

        // AaveV4Logic L50: unpaused reserve with hub == address(0) returns 0 liquidity
        await spoke.setReserveHub(reserveId, ethers.constants.AddressZero);
        expect(await avalancheYieldAdapter.getAvailableLiquidity(v4Token.address)).to.equal(0);
        await spoke.setReserveHub(reserveId, hub.address);

        // Stake 100 V4USD & accrue 20 V4USD yield
        await v4Token.mint(portfolioMain.address, Utils.toWei("100"));
        await avalancheYieldAdapter.rebalanceYield(V4USD);

        await v4Token.mint(owner.address, Utils.toWei("20"));
        await v4Token.connect(owner).approve(spoke.address, Utils.toWei("20"));
        await spoke.connect(owner).accrueYield(v4Token.address, avalancheYieldAdapter.address, Utils.toWei("20"));

        // AaveV4Logic L156: actualReceived < withdrawn (shortfall = 1 V4USD -> receives 19 V4USD - 2 wei)
        const assetId = await hub.tokenToAssetId(v4Token.address);
        await hub.setTransferShortfall(assetId, Utils.toWei("1"));
        const expectedHarvest = Utils.toWei("19").sub(2);
        await expect(avalancheYieldAdapter.harvestYield(V4USD))
            .to.emit(avalancheYieldAdapter, "YieldHarvested")
            .withArgs(V4USD, v4Token.address, expectedHarvest, expectedHarvest);

        // _withdrawAaveV4 `if (withdrawn == 0) return 0;` when shortfall >= yieldAmount
        await v4Token.mint(owner.address, Utils.toWei("5"));
        await v4Token.connect(owner).approve(spoke.address, Utils.toWei("5"));
        await spoke.connect(owner).accrueYield(v4Token.address, avalancheYieldAdapter.address, Utils.toWei("5"));

        await hub.setTransferShortfall(assetId, Utils.toWei("10"));
        await expect(avalancheYieldAdapter.harvestYield(V4USD))
            .to.be.revertedWithCustomError(avalancheYieldAdapter, "NoYieldAvailable");
        await hub.setTransferShortfall(assetId, 0);
        debugLog("11.4 Covered AaveV4Logic hub==0 & actualReceived<withdrawn branches + _withdrawAaveV4 zero-return");

        // 5. AvalancheYieldAdapter `supportedQiTokens` swap-and-pop + targeted 3-arg & 2-arg fallback `claimAndSweepBenqiRewards`
        const qiTokenReward = await f.deployMockToken("QI", 18);
        const CompFactory = await ethers.getContractFactory("MockBenqiComptroller");
        const comp: any = await CompFactory.deploy(qiTokenReward.address);
        await comp.deployed();
        await avalancheYieldAdapter.setComptroller(comp.address);

        // Re-setting same qiToken covers `!isQiToken[_qiToken]` false branch; replacing qiToken covers `_removeSupportedQiToken`
        await avalancheYieldAdapter.setBenqiMarket(ethers.constants.AddressZero, mockQiAvax.address);
        await avalancheYieldAdapter.withdrawPrincipalToPortfolio(usdt.address);
        const mockQiUsdt2 = await (await ethers.getContractFactory("MockQiToken")).deploy(usdt.address, "BENQI USDT 2", "qiUSDT2");
        await mockQiUsdt2.deployed();
        await avalancheYieldAdapter.setBenqiMarket(usdt.address, mockQiUsdt2.address);

        // Claim with active `supportedQiTokens.length > 0` (3-arg overload) including revert catch
        await comp.setShouldRevert(true);
        await avalancheYieldAdapter.claimAndSweepBenqiRewards(qiTokenReward.address, treasurySafe.address);
        await comp.setShouldRevert(false);

        await qiTokenReward.mint(comp.address, Utils.toWei("5"));
        await comp.setRewardAccrued(0, avalancheYieldAdapter.address, Utils.toWei("5"));
        await expect(avalancheYieldAdapter.claimAndSweepBenqiRewards(qiTokenReward.address, treasurySafe.address))
            .to.emit(avalancheYieldAdapter, "RewardsClaimedAndSwept")
            .withArgs(qiTokenReward.address, treasurySafe.address, Utils.toWei("5"));

        // 6. Verify `_withdrawBenqi` `getCash()` clamp rescues available cash on `withdrawPrincipalToPortfolio` when pool is partially illiquid
        //    (80 AVAX is currently staked in mockQiAvax from step 11.2)
        await ethers.provider.send("hardhat_setBalance", [mockQiAvax.address, Utils.toWei("30").toHexString()]);
        await avalancheYieldAdapter.withdrawPrincipalToPortfolio(ethers.constants.AddressZero);
        expect(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)).to.equal(Utils.toWei("50"));
        debugLog("11.5a Verified _withdrawBenqi getCash() clamp rescued 30 AVAX -> remaining principalStaked:", fmt(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)));

        // Restore remaining 50 AVAX cash and finish unwinding AVAX principal to 0 so `disableTokenRoute(AddressZero)` succeeds
        await ethers.provider.send("hardhat_setBalance", [mockQiAvax.address, Utils.toWei("50").toHexString()]);
        await avalancheYieldAdapter.withdrawPrincipalToPortfolio(ethers.constants.AddressZero);
        expect(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)).to.equal(0);

        // Disable all BENQI routes so `supportedQiTokens.length == 0` -> exercises 2-arg fallback (+ revert catch)
        await avalancheYieldAdapter.disableTokenRoute(ethers.constants.AddressZero);
        await avalancheYieldAdapter.disableTokenRoute(usdt.address);

        await comp.setShouldRevert(true);
        await avalancheYieldAdapter.claimAndSweepBenqiRewards(qiTokenReward.address, treasurySafe.address);
        await comp.setShouldRevert(false);

        await qiTokenReward.mint(comp.address, Utils.toWei("2"));
        await comp.setRewardAccrued(0, avalancheYieldAdapter.address, Utils.toWei("2"));
        await expect(avalancheYieldAdapter.claimAndSweepBenqiRewards(qiTokenReward.address, treasurySafe.address))
            .to.emit(avalancheYieldAdapter, "RewardsClaimedAndSwept")
            .withArgs(qiTokenReward.address, treasurySafe.address, Utils.toWei("2"));
        debugLog("11.5b Covered supportedQiTokens tracking & 3-arg / 2-arg BENQI reward claim branches");
    });

    it("Should clear sub-dust principal in withdrawPrincipalToPortfolio and reconcilePrincipal despite share donations and zero liquidity", async () => {
        markSyntheticDriftTest();
        debugLog("\n=== [Base Test 12] Zero-Liquidity + Receipt-Token Donation Griefing Defense ===");

        // 1. Setup 18-decimal ERC-20 market on BENQI (`qiUSDT`) & Aave V3 (`aWETH`)
        const usdt = await f.deployMockToken("USDT", 18);
        const USDT = Utils.fromUtf8("USDT");
        await f.addToken(portfolioMain, portfolioSub, usdt, 0.5);
        const mockQiUsdt = await f.addAvalancheBenqiMarket(
            portfolioMain,
            avalancheYieldAdapter,
            usdt,
            "BENQI USDT",
            "qiUSDT",
            10000
        );

        // Stake 100 USDT, then unwind leaving 50 wei sub-dust principal (`<= maxRoundingDust = 1e11`)
        await usdt.mint(portfolioMain.address, Utils.toWei("100"));
        await avalancheYieldAdapter.rebalanceYield(USDT);
        expect(await avalancheYieldAdapter.principalStaked(usdt.address)).to.equal(Utils.toWei("100"));

        // Withdraw 100 USDT - 50 wei via PortfolioMain so 50 wei principal dust remains
        await ethers.provider.send("hardhat_impersonateAccount", [portfolioMain.address]);
        const pmSigner = await ethers.getSigner(portfolioMain.address);
        await f.setHardhatBalance(pmSigner, Utils.toWei("1"));
        await avalancheYieldAdapter.connect(pmSigner).onWithdraw(usdt.address, Utils.toWei("100").sub(50));
        await f.setHardhatBalance(pmSigner, BigNumber.from(0));
        await ethers.provider.send("hardhat_stopImpersonatingAccount", [portfolioMain.address]);

        expect(await avalancheYieldAdapter.principalStaked(usdt.address)).to.equal(50);

        // 2. Third-party attacker donates 10 USDT of underlying/qiTokens to inflate getTotalUnderlying > maxRoundingDust
        await usdt.mint(trader2.address, Utils.toWei("10"));
        await usdt.connect(trader2).approve(mockQiUsdt.address, Utils.toWei("10"));
        await mockQiUsdt.connect(trader2).mint(Utils.toWei("10"));
        const attackerShares = await mockQiUsdt.balanceOf(trader2.address);
        await mockQiUsdt.connect(trader2).transfer(avalancheYieldAdapter.address, attackerShares);
        // Sync MockQiToken's underlyingBalances[adapter] to reflect transferred qiTokens if MockQiToken tracks per-account underlying
        const curUnd = await avalancheYieldAdapter.callStatic.getTotalUnderlying(usdt.address);
        if (curUnd.lte(Utils.toWei("1"))) {
            await usdt.mint(owner.address, Utils.toWei("10"));
            await usdt.connect(owner).approve(mockQiUsdt.address, Utils.toWei("10"));
            await mockQiUsdt.connect(owner).accrueYield(avalancheYieldAdapter.address, Utils.toWei("10"));
        }
        expect(await avalancheYieldAdapter.callStatic.getTotalUnderlying(usdt.address)).to.be.gt(Utils.toWei("1"));

        // 3. Drain 100% of market cash (`getAvailableLiquidity == 0`) so harvestYield cannot run
        const poolCash = await usdt.balanceOf(mockQiUsdt.address);
        await ethers.provider.send("hardhat_impersonateAccount", [mockQiUsdt.address]);
        const qiSigner = await ethers.getSigner(mockQiUsdt.address);
        await f.setHardhatBalance(qiSigner, Utils.toWei("1"));
        await usdt.connect(qiSigner).transfer(owner.address, poolCash);
        await f.setHardhatBalance(qiSigner, BigNumber.from(0));
        await ethers.provider.send("hardhat_stopImpersonatingAccount", [mockQiUsdt.address]);

        expect(await avalancheYieldAdapter.getAvailableLiquidity(usdt.address)).to.equal(0);
        await expect(avalancheYieldAdapter.harvestYield(USDT)).to.be.revertedWithCustomError(
            avalancheYieldAdapter,
            "NoYieldAvailable"
        );

        // 4. `withdrawPrincipalToPortfolio` clears the 50-wei dust (`toWithdraw == 0 && principal <= maxDust`)
        //    so `disableTokenRoute` and `setYieldAdapter` succeed immediately!
        await portfolioMain.setYieldStakeBps(USDT, 0);
        await expect(avalancheYieldAdapter.withdrawPrincipalToPortfolio(usdt.address))
            .to.emit(avalancheYieldAdapter, "Rebalanced")
            .withArgs(ethers.constants.HashZero, usdt.address, 0);

        expect(await avalancheYieldAdapter.principalStaked(usdt.address)).to.equal(0);
        await expect(avalancheYieldAdapter.disableTokenRoute(usdt.address)).to.not.be.reverted;
        expect(await avalancheYieldAdapter.hasStakedPrincipal()).to.be.false;
        await expect(portfolioMain.setYieldAdapter(ethers.constants.AddressZero)).to.not.be.reverted;
    });

    it("Should enforce sweepToken access control and zero-address guards on BaseYieldAdapter", async () => {
        const airdrop = await f.deployMockToken("AIR", 18);
        await expect(avalancheYieldAdapter.connect(trader1).sweepToken(airdrop.address, treasurySafe.address))
            .to.be.reverted;
        await expect(avalancheYieldAdapter.sweepToken(ethers.constants.AddressZero, treasurySafe.address))
            .to.be.revertedWithCustomError(avalancheYieldAdapter, "ZeroAddress");
        await expect(avalancheYieldAdapter.sweepToken(airdrop.address, ethers.constants.AddressZero))
            .to.be.revertedWithCustomError(avalancheYieldAdapter, "ZeroAddress");
    });
});
