/**
 * Dexalot PortfolioMain Test Suite
 *
 * Tests PortfolioMain administration, FIFO idle-first vault-buffer liquidity management,
 * keeper/admin impaired-pool rescue, fee buffers, dust tolerance, and token lifecycle on Avalanche C-Chain.
 *
 * ============================================================================
 * HOW TO RUN & VALIDATE AUDIT TRACES + GLOBAL INVARIANTS
 * ============================================================================
 * 1. Standard run (global `afterEach` protocol invariants run silently on every test):
 *      npx hardhat test ./test/TestPortfolioMain.ts
 *
 * 2. Full state-delta & invariant audit trace (prints per-step delta boxes + `afterEach`
 *    summaries to stdout and writes `coverage/audit-trace.md` & `coverage/audit-trace.jsonl`):
 *      AUDIT_TRACE=true npx hardhat test ./test/TestPortfolioMain.ts
 *
 * 3. Verbose debug logs (existing `debugLog` output + audit boxes):
 *      TEST_DEBUG=true npx hardhat test ./test/TestPortfolioMain.ts
 *
 * 4. Non-strict diagnostic mode (logs invariant violations as warnings without failing tests):
 *      AUDIT_TRACE=true AUDIT_STRICT=false npx hardhat test ./test/TestPortfolioMain.ts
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
    PortfolioBridgeMain,
    PortfolioMain,
    PortfolioSub,
    TokenVestingCloneFactory,
    TokenVestingCloneable,
    TokenVestingCloneable__factory,
} from "../typechain-types";

import * as f from "./MakeTestSuite";
import {
    auditStep,
    assertYieldInvariants,
    AuditAssetContext,
    markSyntheticDriftTest,
    registerGlobalInvariantHooks,
} from "./helpers/AuditTracer";

import { expect } from "chai";
import { ethers, upgrades } from "hardhat";
import { SignerWithAddress } from '@nomiclabs/hardhat-ethers/signers';
import { BigNumber } from "ethers";

const DEBUG = process.env.TEST_DEBUG === "true" || process.env.DEBUG === "1";
// RUN : TEST_DEBUG=true npx hardhat test ./test/TestPortfolioMain.ts
const debugLog = (...args: any[]) => {
    if (DEBUG) console.log(...args);
};


const fmt = (v: BigNumber, dec = 18) => `${ethers.utils.formatUnits(v, dec)} (${v.toString()} raw)`;

describe("Portfolio Main", () => {
    let portfolioSub: PortfolioSub;
    let portfolioMain: PortfolioMain;
    let portfolioBridgeMain: PortfolioBridgeMain;
    let avalancheYieldAdapter: AvalancheYieldAdapter;
    let mockQiAvax: MockQiAvax;
    let owner: SignerWithAddress;
    let admin: SignerWithAddress;
    let auctionAdmin: SignerWithAddress;
    let trader1: SignerWithAddress;
    let trader2: SignerWithAddress;

    let factory: TokenVestingCloneFactory;
    let TokenVestingCloneable: TokenVestingCloneable__factory;
    let tokenVesting: TokenVestingCloneable;

    const AVAX: string = Utils.fromUtf8("AVAX");

    let srcChainListOrgId: number;

    const tokenDecimals = 18;
    const auctionMode: any = 0;

    // Fast dynamic slot lookup for byte-packed `nativeDepositsRestricted` (checks 0x13a first, falls back to 300..350)
    const enableNativeDepositsRestricted = async () => {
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

    // Fast dynamic slot lookup for `yieldAdapter` (checks 300..360 first, falls back to 0..450)
    // const findYieldAdapterSlot = async (expectedAdapterAddr: string) => {
    //     const normalized = expectedAdapterAddr.toLowerCase().slice(2);
    //     const candidates = [
    //         ...Array.from({ length: 61 }, (_, i) => 300 + i),
    //         ...Array.from({ length: 451 }, (_, i) => i),
    //     ];
    //     for (const s of candidates) {
    //         const slotHex = ethers.utils.hexZeroPad(BigNumber.from(s).toHexString(), 32);
    //         const val = await ethers.provider.getStorageAt(portfolioMain.address, slotHex);
    //         if (val.toLowerCase().endsWith(normalized)) {
    //             return slotHex;
    //         }
    //     }
    //     throw new Error("yieldAdapter slot not found");
    // };

    before(async () => {
        const {
            owner: owner1,
            admin: admin1,
            auctionAdmin: admin2,
            trader1: t1,
            trader2: t2,
            //treasurySafe: ts
        } = await f.getAccounts();
        owner = owner1;
        admin = admin1;
        auctionAdmin = admin2;
        trader1 = t1;
        trader2 = t2;
        //treasurySafe = ts;

        debugLog("Owner", owner.address);
        debugLog("Admin", admin.address);
        debugLog("AuctionAdmin", auctionAdmin.address);
        debugLog("Trader1", trader1.address);
        debugLog("Trader2", trader2.address);
        const portfolioContracts = await f.deployCompleteAvaxPortfolio();
        if (DEBUG) {
            await f.printTokens([portfolioContracts.portfolioMain], portfolioContracts.portfolioSub, portfolioContracts.portfolioBridgeSub);
        }
        TokenVestingCloneable = await ethers.getContractFactory("TokenVestingCloneable") as TokenVestingCloneable__factory;
    });

    beforeEach(async function () {
        const portfolioContracts = await f.deployCompleteAvaxPortfolio(true);
        portfolioMain = portfolioContracts.portfolioMain;
        portfolioSub = portfolioContracts.portfolioSub;
        portfolioBridgeMain = portfolioContracts.portfolioBridgeMainnet;
        avalancheYieldAdapter = portfolioContracts.avalancheYieldAdapter;
        mockQiAvax = portfolioContracts.mockQiAvax;

        const { cChain } = f.getChains();
        srcChainListOrgId = cChain.chainListOrgId;
    });

    // Global Idea #2 Hook: automatically enforces all 4 Vault-Buffer & Adapter invariants after EVERY test in this suite
    registerGlobalInvariantHooks(() => ({
        label: "AVAX",
        portfolioMain,
        portfolioSub,
        yieldAdapter: avalancheYieldAdapter,
    }));

    it("Should not initialize again after deployment", async function () {
        debugLog("\n=== [PM Test 1] Re-initialization Guard ===");
        await expect(portfolioMain.initialize(AVAX, srcChainListOrgId)).to.be.revertedWith("Initializable: contract is already initialized");
        debugLog("1.1 Re-initialization reverted as expected");
    });

    it("Should not add native token again after deployment", async function () {
        debugLog("\n=== [PM Test 2] Duplicate Native addToken Guard ===");
        await expect(portfolioMain.addToken(AVAX, ethers.constants.AddressZero, 18, 18, '0', ethers.utils.parseUnits('0.5', 18)))
            .to.be.revertedWithCustomError(portfolioMain, "TokenAlreadyExists");
        debugLog("2.1 Duplicate native AVAX addToken reverted with TokenAlreadyExists");
    });

    it("Should revert addToken when symbol is bytes32(0)", async () => {
        debugLog("\n=== [PM Test 2b] Zero-Symbol addToken Guard ===");
        const mockToken = await f.deployMockToken("ZERO", 18);
        await expect(
            portfolioMain.addToken(
                ethers.constants.HashZero,
                mockToken.address,
                18,
                18,
                "0",
                Utils.toWei("0.5")
            )
        ).to.be.revertedWithCustomError(portfolioMain, "TokenNotSupported");
        debugLog("2b.1 addToken(bytes32(0)) reverted with TokenNotSupported | tokenList len:", (await portfolioMain.getTokenList()).length);
    });

    it("Can only remove mainnet native token if no balances", async function () {
        debugLog("\n=== [PM Test 3] Remove Native Token Balance Guard ===");
        await f.depositNative(portfolioMain, trader1, '50');
        debugLog(
            "3.1 Deposited 50 AVAX -> pmIdle:",
            fmt(await ethers.provider.getBalance(portfolioMain.address)),
            "| staked:",
            fmt(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero))
        );
        await portfolioMain.pause();
        await expect(portfolioMain.removeToken(AVAX, srcChainListOrgId))
            .to.be.revertedWithCustomError(portfolioMain, "NonZeroBalance");
        expect(await portfolioMain.nativeDepositsRestricted()).to.be.false;
        await portfolioMain.unpause();

        await f.withdrawToken(portfolioSub, trader1, AVAX, 18, "50");
        debugLog(
            "3.2 Withdrew 50 AVAX -> pmIdle:",
            fmt(await ethers.provider.getBalance(portfolioMain.address)),
            "| staked:",
            fmt(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero))
        );

        await portfolioMain.pause();
        await expect(portfolioMain.removeToken(AVAX, srcChainListOrgId)).to.emit(portfolioMain, "ParameterUpdated")
            .withArgs(AVAX, "P-REMOVETOKEN", 0, 0);
        expect(await portfolioMain.nativeDepositsRestricted()).to.be.true;
        debugLog("3.3 Removed AVAX cleanly -> nativeDepositsRestricted:", await portfolioMain.nativeDepositsRestricted());
    });

    it("Should not allow native deposits if restricted", async function () {
        debugLog("\n=== [PM Test 4] Restricted Native Deposits & setYieldStakeBps Guard ===");
        const WAVAX = Utils.fromUtf8("WAVAX");
        const wavax = await f.deployMockWrappedToken("WAVAX", 18);
        await portfolioMain.addToken(WAVAX, wavax.address, 18, 18, "0", ethers.utils.parseUnits("0.1", 18));
        await portfolioMain.setWrappedNative(WAVAX);

        await portfolioMain.pause();
        await expect(portfolioMain.removeToken(AVAX, srcChainListOrgId))
            .to.emit(portfolioMain, "ParameterUpdated")
            .withArgs(AVAX, "P-REMOVETOKEN", 0, 0);
        expect(await portfolioMain.nativeDepositsRestricted()).to.be.true;

        await expect(portfolioMain.setYieldStakeBps(AVAX, 5000))
            .to.be.revertedWithCustomError(portfolioMain, "NativeDepositsNotSupported");

        await portfolioMain.setWrappedNative(ethers.constants.HashZero);
        await portfolioMain.unpause();

        await expect(f.depositNative(portfolioMain, trader1, "50"))
            .to.be.revertedWithCustomError(portfolioMain, "NativeDepositsNotSupported");
        debugLog("4.1 Restricted native deposit & setYieldStakeBps(AVAX) reverted with NativeDepositsNotSupported");
    });

    it("Should be able to add native token again if native is removed", async function () {
        debugLog("\n=== [PM Test 5] Re-add Native Token After Removal ===");
        await portfolioMain.pause();
        await expect(portfolioMain.removeToken(AVAX, srcChainListOrgId)).to.emit(portfolioMain, "ParameterUpdated")
            .withArgs(AVAX, "P-REMOVETOKEN", 0, 0);
        expect(await portfolioMain.nativeDepositsRestricted()).to.be.true;
        await portfolioMain.unpause();
        await portfolioMain.addToken(AVAX, ethers.constants.AddressZero, 18, 18, '0', ethers.utils.parseUnits('0.5', 18));

        expect(await portfolioMain.nativeDepositsRestricted()).to.be.false;
        await f.depositNative(portfolioMain, trader1, '50');
        const res = await portfolioSub.getBalance(trader1.address, AVAX);
        debugLog("5.1 Re-added AVAX & deposited 50 -> subnet total:", fmt(res.total));
        expect(res.total).to.equal(ethers.utils.parseUnits('50', 18));
    });

    it("Should add and remove ERC20 token to portfolio main", async () => {
        debugLog("\n=== [PM Test 6] ERC20 Add & Remove Token ===");
        const { trader1 } = await f.getAccounts();
        const token_symbol = "USDT";
        const token_decimals = 18;
        const usdt = await f.deployMockToken(token_symbol, token_decimals);
        const USDT = Utils.fromUtf8(await usdt.symbol());
        const decimals = await usdt.decimals();

        await expect(portfolioMain.connect(trader1).addToken(USDT, usdt.address, decimals, decimals, '0', ethers.utils.parseUnits('0.5', token_decimals))).to.be.revertedWith(/AccessControl:/);
        await portfolioMain.addToken(USDT, usdt.address, decimals, decimals, '0', ethers.utils.parseUnits('0.5', token_decimals));
        const tokens = await portfolioMain.getTokenList();
        expect(tokens.find((token: string) => token === USDT)).to.equal(USDT);

        await expect(portfolioMain.removeToken(USDT, srcChainListOrgId)).to.be.revertedWith("Pausable: not paused");
        await portfolioMain.pause();
        await expect(portfolioMain.connect(trader1).removeToken(USDT, srcChainListOrgId)).to.be.revertedWith(/AccessControl:/);

        await expect(portfolioMain.removeToken(USDT, srcChainListOrgId))
            .to.emit(portfolioMain, "ParameterUpdated")
            .withArgs(USDT, "P-REMOVETOKEN", 0, 0);

        await portfolioMain.removeToken(Utils.fromUtf8("MOCK"), srcChainListOrgId);
        debugLog("6.1 Added, removed USDT & no-op removed MOCK");
    });

    it("Should not add ERC20 token to portfolio main if parameters are incorrect", async () => {
        debugLog("\n=== [PM Test 7] Invalid ERC20 addToken Parameter Guards ===");
        const token_symbol = "USDT";
        const token_decimals = 18;
        const usdt = await f.deployMockToken(token_symbol, token_decimals);
        const USDT = Utils.fromUtf8(await usdt.symbol());

        await expect(portfolioMain.addToken(USDT, usdt.address, 0, 0, '0', ethers.utils.parseUnits('0.5', token_decimals)))
            .to.be.revertedWithCustomError(portfolioMain, "ZeroDecimalsNotAllowed");
        await expect(portfolioMain.addToken(USDT, ethers.constants.AddressZero, tokenDecimals, tokenDecimals, '0', ethers.utils.parseUnits('0.5', token_decimals)))
            .to.be.revertedWithCustomError(portfolioMain, "ZeroAddress");
        await expect(portfolioMain.addToken(Utils.fromUtf8("MOCK"), usdt.address, tokenDecimals, tokenDecimals, '0', ethers.utils.parseUnits('0.5', token_decimals)))
            .to.be.revertedWithCustomError(portfolioMain, "TokenSymbolMismatch");
        await expect(portfolioMain.addToken(USDT, usdt.address, 2, 2, '0', ethers.utils.parseUnits('0.5', token_decimals)))
            .to.be.revertedWithCustomError(portfolioMain, "TokenDecimalsMismatch");
        debugLog("7.1 All 4 invalid addToken parameter guards verified");
    });

    it("Should not remove erc20 if it has deposits", async () => {
        debugLog("\n=== [PM Test 8] Non-Zero ERC20 Balance Removal Guard ===");
        const { trader1 } = await f.getAccounts();
        const token_symbol = "USDT";
        const token_decimals = 18;
        const usdt = await f.deployMockToken(token_symbol, token_decimals);
        const USDT = Utils.fromUtf8(await usdt.symbol());

        await usdt.mint(trader1.address, ethers.utils.parseEther("100"));
        await f.addToken(portfolioMain, portfolioSub, usdt, 1);
        await f.depositToken(portfolioMain, trader1, usdt, token_decimals, USDT, "100");

        const subBal = (await portfolioSub.getBalance(trader1.address, USDT)).total;
        debugLog("8.1 Deposited 100 USDT -> subnet total:", fmt(subBal));
        expect(subBal.toString()).to.equal(Utils.parseUnits("100", token_decimals));
        await portfolioMain.pause();
        await expect(portfolioMain.removeToken(USDT, srcChainListOrgId))
            .to.be.revertedWithCustomError(portfolioMain, "NonZeroBalance");
        debugLog("8.2 removeToken(USDT) reverted with NonZeroBalance");
    });

    it("Should pause and unpause Portfolio & PBridge when out of synch", async function () {
        debugLog("\n=== [PM Test 9] Pause/Unpause Synchronization ===");
        await expect(portfolioBridgeMain.pause()).to.be.revertedWith(/AccessControl:/);

        await portfolioBridgeMain.grantRole(await portfolioBridgeMain.BRIDGE_USER_ROLE(), owner.address);
        await portfolioBridgeMain.connect(owner).pause();
        expect(await portfolioBridgeMain.paused()).to.be.true;

        await portfolioMain.pause();
        expect(await portfolioMain.paused()).to.be.true;
        expect(await portfolioBridgeMain.paused()).to.be.true;

        await portfolioBridgeMain.connect(owner).unpause();
        expect(await portfolioBridgeMain.paused()).to.be.false;
        await portfolioMain.unpause();
        expect(await portfolioMain.paused()).to.be.false;
        expect(await portfolioBridgeMain.paused()).to.be.false;

        await portfolioMain.pause();
        expect(await portfolioMain.paused()).to.be.true;
        expect(await portfolioBridgeMain.paused()).to.be.true;

        await portfolioMain.unpause();
        expect(await portfolioMain.paused()).to.be.false;
        expect(await portfolioBridgeMain.paused()).to.be.false;
        debugLog("9.1 PortfolioMain & PortfolioBridgeMain pause/unpause sync verified");
    });

    it("Should set Minimum Deposit Multiplier", async () => {
        debugLog("\n=== [PM Test 10] Minimum Deposit Multiplier ===");
        const token_symbol = "USDT";
        const token_decimals = 18;
        const usdt = await f.deployMockToken(token_symbol, token_decimals);
        const USDT = Utils.fromUtf8(await usdt.symbol());
        const gasSwapRatio = 0.5;
        await f.addToken(portfolioMain, portfolioSub, usdt, gasSwapRatio);

        const currMultp = 19; // 1.9x
        expect(await portfolioMain.minDepositMultiplier()).to.equal(currMultp);
        const minDepAmount = Utils.parseUnits(gasSwapRatio.toString(), tokenDecimals).mul(currMultp).div(10);
        debugLog("10.1 Default multiplier:", currMultp, "| minDepositAmount(USDT):", fmt(minDepAmount));

        expect(await portfolioMain.getMinDepositAmount(USDT)).to.equal(minDepAmount);

        await expect(portfolioMain.connect(trader1).setMinDepositMultiplier(15)).to.be.revertedWith(/AccessControl:/);
        await expect(portfolioMain.setMinDepositMultiplier(9))
            .to.be.revertedWithCustomError(portfolioMain, "InvalidMinDepositMultiplier");
        await expect(portfolioMain.setMinDepositMultiplier(10))
            .to.emit(portfolioMain, "ParameterUpdated")
            .withArgs(Utils.fromUtf8("PortfolioMain"), "P-MINDEP-MULT", currMultp, 10);
        debugLog("10.2 Updated minDepositMultiplier -> 10 | new minDepositAmount:", fmt(await portfolioMain.getMinDepositAmount(USDT)));
    });

    it("Should get token details", async () => {
        debugLog("\n=== [PM Test 11] getTokenDetails ===");
        const token_symbol = "USDT";
        const token_decimals = 18;
        const usdt = await f.deployMockToken(token_symbol, token_decimals);
        const USDT = Utils.fromUtf8(await usdt.symbol());
        await f.addToken(portfolioMain, portfolioSub, usdt, 0.5);

        let tokenDetails = await portfolioMain.getTokenDetails(USDT);
        expect(tokenDetails.tokenAddress).to.equal(usdt.address);
        expect(tokenDetails.auctionMode).to.equal(0);
        expect(tokenDetails.decimals).to.equal(token_decimals);
        expect(tokenDetails.srcChainId).to.equal(srcChainListOrgId);
        expect(tokenDetails.isVirtual).to.equal(false);

        tokenDetails = await portfolioMain.getTokenDetails(AVAX);
        expect(tokenDetails.tokenAddress).to.equal(ethers.constants.AddressZero);
        expect(tokenDetails.auctionMode).to.equal(0);
        expect(tokenDetails.decimals).to.equal(18);
        expect(tokenDetails.srcChainId).to.equal(srcChainListOrgId);
        expect(tokenDetails.isVirtual).to.equal(false);

        tokenDetails = await portfolioMain.getTokenDetails(Utils.fromUtf8("USDC"));
        expect(tokenDetails.tokenAddress).to.equal(ethers.constants.AddressZero);
        expect(tokenDetails.auctionMode).to.equal(0);
        expect(tokenDetails.decimals).to.equal(0);
        expect(tokenDetails.srcChainId).to.equal(0);
        expect(tokenDetails.isVirtual).to.equal(false);
        debugLog("11.1 getTokenDetails verified for USDT, AVAX, and unknown USDC");
    });

    it("Should use processXFerPayload() correctly", async () => {
        debugLog("\n=== [PM Test 12] processXFerPayload Guards ===");
        const { owner, trader2 } = await f.getAccounts();

        await portfolioMain.grantRole(await portfolioMain.PORTFOLIO_BRIDGE_ROLE(), owner.address);

        const xfer: any = {
            nonce: 0,
            transaction: 1, // DEPOSIT
            trader: Utils.addressToBytes32(trader2.address),
            symbol: AVAX,
            quantity: Utils.toWei("0.01"),
            timestamp: BigNumber.from(await f.latestTime()),
            customdata: Utils.emptyCustomData()
        };

        await expect(portfolioMain.connect(trader1).processXFerPayload(xfer))
            .to.be.revertedWith(/AccessControl:/);
        await expect(portfolioMain.processXFerPayload(xfer))
            .to.be.revertedWithCustomError(portfolioMain, "UnsupportedTransactionType");

        xfer.trader = Utils.addressToBytes32(owner.address);
        xfer.transaction = 0; // WITHDRAW
        xfer.quantity = 0;
        await expect(portfolioMain.processXFerPayload(xfer))
            .to.be.revertedWithCustomError(portfolioMain, "ZeroAmount");

        xfer.trader = ethers.constants.HashZero;
        xfer.quantity = Utils.toWei("0.01");
        await expect(portfolioMain.processXFerPayload(xfer))
            .to.be.revertedWithCustomError(portfolioMain, "ZeroAddress");

        xfer.trader = Utils.addressToBytes32(owner.address);
        debugLog("12.1 Testing 0.01 AVAX withdraw with 0 idle & 0 staked -> expect YieldWithdrawalShortfall");
        await expect(portfolioMain.processXFerPayload(xfer))
            .to.be.revertedWithCustomError(portfolioMain, "YieldWithdrawalShortfall");

        await portfolioMain.setYieldAdapter(ethers.constants.AddressZero);
        debugLog("12.2 Unset yieldAdapter -> testing 0.01 AVAX withdraw with 0 idle -> expect YieldWithdrawalShortfall");
        await expect(portfolioMain.processXFerPayload(xfer))
            .to.be.revertedWithCustomError(portfolioMain, "YieldWithdrawalShortfall");
    });
    it("Should keep deposits idle until keeper rebalance, settle <=idle withdrawals via FIFO fast-path, and refill/unwind via keeper rebalance during pool impairment", async () => {
        debugLog("\n=== [PM Test 13] FIFO Idle-First Waterfall, Shortfall Redemption & Keeper Buffer Refill ===");
        const auditCtx: AuditAssetContext = {
            suite: "TestPortfolioMain :: PM Test 13",
            portfolioMain,
            portfolioSub,
            yieldAdapter: avalancheYieldAdapter,
            hostSymbol: AVAX,
            underlyingAddress: ethers.constants.AddressZero,
            decimals: 18,
            trader: trader1.address,
        };

        // 1. User deposits stay 100% idle in PortfolioMain until keeper calls rebalanceYield
        await auditStep("13.1 Deposit 100 AVAX (stays 100% idle)", auditCtx, async () =>
            f.depositNative(portfolioMain, trader1, "100")
        );
        expect(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)).to.equal(0);
        expect(await ethers.provider.getBalance(portfolioMain.address)).to.equal(Utils.toWei("100"));

        await auditStep("13.2 Keeper rebalanceYield(AVAX) at 8000 bps", auditCtx, async () =>
            avalancheYieldAdapter.rebalanceYield(AVAX)
        );
        expect(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)).to.equal(Utils.toWei("80"));
        expect(await ethers.provider.getBalance(portfolioMain.address)).to.equal(Utils.toWei("20"));

        // 2. Subsequent deposit stays idle (no user-triggered lending supply)
        await auditStep("13.3 Deposit 1 AVAX (no auto-supply)", auditCtx, async () =>
            f.depositNative(portfolioMain, trader1, "1")
        );
        expect(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)).to.equal(Utils.toWei("80"));
        expect(await ethers.provider.getBalance(portfolioMain.address)).to.equal(Utils.toWei("21"));

        // 3. Healthy pool: withdrawals <= idle pay straight from idle even when yieldStakeBps=0
        await portfolioMain.setYieldStakeBps(AVAX, 0);
        await auditStep("13.4 Healthy pool withdraw 1 AVAX (<= idle)", auditCtx, async () =>
            f.withdrawToken(portfolioSub, trader1, AVAX, 18, "1")
        );
        expect(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)).to.equal(Utils.toWei("80"));
        expect(await ethers.provider.getBalance(portfolioMain.address)).to.equal(Utils.toWei("20"));

        // 4a. Impaired pool (liq=15 < staked=80): FIFO idle-first pays 12 AVAX (<= idle=20) straight from idle
        //     with zero external calls, leaving 8 AVAX idle and 80 AVAX staked
        await portfolioMain.setYieldStakeBps(AVAX, 8000);
        await ethers.provider.send("hardhat_setBalance", [mockQiAvax.address, Utils.toWei("15").toHexString()]);
        await auditStep("13.5a Impaired pool FIFO idle withdraw 12 AVAX (<= idle=20)", auditCtx, async () =>
            f.withdrawToken(portfolioSub, trader1, AVAX, 18, "12")
        );
        expect(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)).to.equal(Utils.toWei("80"));
        expect(await ethers.provider.getBalance(portfolioMain.address)).to.equal(Utils.toWei("8"));

        // 4b. Keeper rebalanceYield(AVAX) at 8000 bps refills the hot buffer asynchronously from the impaired pool:
        //     total user funds = 8 + 80 = 88 -> targetStaked = 70.4 -> pulls min(9.6, liq=15) = 9.6 AVAX into idle (17.6 idle)
        await auditStep("13.5b Keeper rebalanceYield(AVAX) refills idle buffer (pulls 9.6 AVAX)", auditCtx, async () =>
            avalancheYieldAdapter.rebalanceYield(AVAX)
        );
        expect(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)).to.equal(Utils.toWei("70.4"));
        expect(await ethers.provider.getBalance(portfolioMain.address)).to.equal(Utils.toWei("17.6"));

        // 4c. Withdrawal > idle (20 AVAX > 17.6 idle -> shortfall = 2.4 <= remaining liq 5.4) pulls strictly 2.4 AVAX shortfall
        await auditStep("13.5c Shortfall withdraw 20 AVAX (17.6 idle + 2.4 pool shortfall)", auditCtx, async () =>
            f.withdrawToken(portfolioSub, trader1, AVAX, 18, "20")
        );
        expect(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)).to.equal(Utils.toWei("68"));
        expect(await ethers.provider.getBalance(portfolioMain.address)).to.equal(0);

        // 5. Restore pool liquidity, set 0 bps, and unwind via keeper rebalanceYield(AVAX)
        await portfolioMain.setYieldStakeBps(AVAX, 0);
        await ethers.provider.send("hardhat_setBalance", [mockQiAvax.address, Utils.toWei("68").toHexString()]);
        await auditStep("13.6 Keeper rebalanceYield(AVAX) unwind at 0 bps", auditCtx, async () =>
            avalancheYieldAdapter.rebalanceYield(AVAX)
        );
        expect(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)).to.equal(0);
        expect(await ethers.provider.getBalance(portfolioMain.address)).to.equal(Utils.toWei("68"));

        // 6. With staked == 0, withdrawal <= idle pays straight from idle
        await auditStep("13.7 Post-unwind withdraw 0.5 AVAX from idle", auditCtx, async () =>
            f.withdrawToken(portfolioSub, trader1, AVAX, 18, "0.5")
        );
        expect(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)).to.equal(0);
        expect(await ethers.provider.getBalance(portfolioMain.address)).to.equal(Utils.toWei("67.5"));

        await assertYieldInvariants(auditCtx, "PM Test 13 Final Check");
    });

    it("Should enforce ON_BEHALF_ROLE for deposits on behalf of another user (including TokenVesting)", async function () {
        debugLog("\n=== [PM Test 14] ON_BEHALF_ROLE & TokenVesting ===");
        const start = await f.latestTime() + 10000;
        const cliff = 20000;
        const duration = 120000;
        const startPortfolioDeposits = start - 10000;
        const revocable = true;
        const percentage = 15;
        const period = 0;

        factory = await f.deployTokenVestingCloneFactory();
        await factory.createTokenVesting(trader2.address, start, cliff, duration, startPortfolioDeposits,
            revocable, percentage, period, portfolioMain.address, owner.address);
        const count = await factory.count();
        tokenVesting = TokenVestingCloneable.attach(await factory.getClone(count.sub(1)));

        const token_symbol = "USDT";
        const token_decimals = 18;
        const usdt = await f.deployMockToken(token_symbol, token_decimals);
        await usdt.deployed();
        const USDT = Utils.fromUtf8(await usdt.symbol());

        await expect(portfolioMain.connect(trader1).addToken(USDT, usdt.address, token_decimals, token_decimals, '0', ethers.utils.parseUnits('0.5', token_decimals))).to.be.revertedWith(/AccessControl:/);
        await expect(portfolioSub.connect(trader1).addToken(USDT, usdt.address, srcChainListOrgId, await usdt.decimals(), await usdt.decimals(), auctionMode, '0', ethers.utils.parseUnits('0.5', token_decimals), USDT)).to.be.revertedWith(/AccessControl:/);

        await portfolioMain.grantRole(await portfolioMain.DEFAULT_ADMIN_ROLE(), trader2.address);
        await portfolioSub.grantRole(await portfolioSub.DEFAULT_ADMIN_ROLE(), trader2.address);
        await portfolioMain.revokeRole(await portfolioMain.DEFAULT_ADMIN_ROLE(), auctionAdmin.address);
        await portfolioSub.revokeRole(await portfolioSub.DEFAULT_ADMIN_ROLE(), auctionAdmin.address);
        await expect(portfolioMain.connect(auctionAdmin).addToken(USDT, usdt.address, token_decimals, token_decimals, '0', ethers.utils.parseUnits('0.5', token_decimals))).to.be.revertedWith(/AccessControl:/);
        await expect(portfolioSub.connect(auctionAdmin).addToken(USDT, usdt.address, auctionMode, await usdt.decimals(), await usdt.decimals(), auctionMode, '0', ethers.utils.parseUnits('0.5', token_decimals), USDT)).to.be.revertedWith(/AccessControl:/);

        await portfolioMain.addToken(USDT, usdt.address, token_decimals, token_decimals, '0', ethers.utils.parseUnits('0.5', token_decimals));
        await portfolioSub.addToken(USDT, usdt.address, srcChainListOrgId, await usdt.decimals(), await usdt.decimals(), auctionMode, '0', ethers.utils.parseUnits('0.5', token_decimals), USDT);

        await usdt.mint(owner.address, Utils.toWei('10000'));
        await expect(usdt.transfer(tokenVesting.address, Utils.toWei('1000')))
            .to.emit(usdt, "Transfer")
            .withArgs(owner.address, tokenVesting.address, Utils.toWei('1000'));

        const ON_BEHALF_ROLE = await portfolioMain.ON_BEHALF_ROLE();

        await usdt.mint(trader2.address, Utils.toWei('10'));
        await usdt.connect(trader2).approve(portfolioMain.address, Utils.toWei('10'));
        await expect(
            portfolioMain.connect(trader2).depositToken(trader1.address, USDT, Utils.toWei('1'), 0)
        ).to.be.revertedWithCustomError(portfolioMain, "UnauthorizedSender");
        await expect(
            portfolioMain.connect(trader2).depositNative(trader1.address, 0, { value: Utils.toWei('1') })
        ).to.be.revertedWithCustomError(portfolioMain, "UnauthorizedSender");

        await ethers.provider.send("evm_increaseTime", [5000]);
        await ethers.provider.send("evm_mine", []);
        await usdt.connect(trader2).approve(tokenVesting.address, Utils.toWei('150'));
        await usdt.connect(trader2).approve(portfolioMain.address, Utils.toWei('150'));
        await expect(
            tokenVesting.connect(trader2).releaseToPortfolio(usdt.address)
        ).to.be.revertedWithCustomError(portfolioMain, "UnauthorizedSender");

        await expect(portfolioMain.connect(trader1).grantRole(ON_BEHALF_ROLE, tokenVesting.address))
            .to.be.revertedWith(/AccessControl:/);
        await portfolioMain.connect(owner).grantRole(ON_BEHALF_ROLE, tokenVesting.address);
        expect(await portfolioMain.hasRole(ON_BEHALF_ROLE, tokenVesting.address)).to.be.true;

        const trader2BalBefore = await usdt.balanceOf(trader2.address);
        await tokenVesting.connect(trader2).releaseToPortfolio(usdt.address);
        debugLog("14.1 TokenVesting released USDT to trader2 -> subnet total:", fmt((await portfolioSub.getBalance(trader2.address, USDT))[0]));
        expect((await portfolioSub.getBalance(trader2.address, USDT))[0]).to.equal(Utils.toWei('150'));
        expect(await usdt.balanceOf(trader2.address)).to.equal(trader2BalBefore);

        await portfolioMain.connect(owner).grantRole(ON_BEHALF_ROLE, owner.address);
        expect(await portfolioMain.hasRole(ON_BEHALF_ROLE, owner.address)).to.be.true;

        await f.depositTokenOnBehalfOf(portfolioMain, owner, trader1, usdt, token_decimals, USDT, "1");
        expect((await portfolioSub.getBalance(trader1.address, USDT)).total.toString()).to.equal(Utils.parseUnits("1", token_decimals));

        await portfolioMain.connect(owner).depositNative(trader1.address, 0, { value: Utils.toWei('2') });
        expect((await portfolioSub.getBalance(trader1.address, AVAX)).total).to.equal(Utils.toWei('2'));
        debugLog("14.2 Owner deposited 1 USDT & 2 AVAX on behalf of trader1");

        await portfolioMain.connect(owner).revokeRole(ON_BEHALF_ROLE, owner.address);
        expect(await portfolioMain.hasRole(ON_BEHALF_ROLE, owner.address)).to.be.false;

        await expect(
            f.depositTokenOnBehalfOf(portfolioMain, owner, trader1, usdt, token_decimals, USDT, "1")
        ).to.be.revertedWithCustomError(portfolioMain, "UnauthorizedSender");
        await expect(
            portfolioMain.connect(owner).depositNative(trader1.address, 0, { value: Utils.toWei('1') })
        ).to.be.revertedWithCustomError(portfolioMain, "UnauthorizedSender");
        debugLog("14.3 Revoked ON_BEHALF_ROLE -> subsequent on-behalf deposits reverted");
    });

    it("Should block replacing yieldAdapter or removing token while principal remains, allow replacement once unwound, and enforce 6-decimal dust limits", async () => {
        debugLog("\n=== [PM Test 15] Adapter Replacement, Token Removal & 6-Decimal Dust Limits ===");
        await f.depositNative(portfolioMain, trader1, "100");
        await avalancheYieldAdapter.rebalanceYield(AVAX);
        debugLog(
            "15.1 Deposited 100 AVAX & rebalanced -> staked:",
            fmt(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)),
            "| hasStakedPrincipal:",
            await avalancheYieldAdapter.hasStakedPrincipal()
        );
        expect(await avalancheYieldAdapter.hasStakedPrincipal()).to.be.true;

        // Also verify removeToken reverts with NonZeroBalance while principalStaked > 0 even if PM idle is 0
        await portfolioMain.setYieldStakeBps(AVAX, 10000);
        await avalancheYieldAdapter.rebalanceYield(AVAX);
        expect(await ethers.provider.getBalance(portfolioMain.address)).to.equal(0);
        await portfolioMain.pause();
        await expect(portfolioMain.removeToken(AVAX, srcChainListOrgId))
            .to.be.revertedWithCustomError(portfolioMain, "NonZeroBalance");
        await portfolioMain.unpause();
        debugLog("15.1b Verified removeToken(AVAX) reverts with NonZeroBalance when idle==0 and principalStaked==100");

        const AvalancheYieldAdapterFactory = await ethers.getContractFactory("AvalancheYieldAdapter");
        const replacementAdapter = await upgrades.deployProxy(
            AvalancheYieldAdapterFactory,
            [portfolioMain.address, ethers.constants.AddressZero, ethers.constants.AddressZero],
            { kind: "transparent" }
        );
        await expect(portfolioMain.setYieldAdapter(replacementAdapter.address))
            .to.be.revertedWithCustomError(portfolioMain, "NonZeroBalance");

        // Accrue 2 AVAX yield, then unwind principal -> principalStaked == 0 -> hasStakedPrincipal() == false
        await mockQiAvax.connect(owner).accrueYield(avalancheYieldAdapter.address, { value: Utils.toWei("2") });
        await avalancheYieldAdapter.withdrawPrincipalToPortfolio(ethers.constants.AddressZero);
        debugLog(
            "15.2 Unwound principal w/ 2 AVAX yield -> staked:",
            fmt(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)),
            "| hasStakedPrincipal:",
            await avalancheYieldAdapter.hasStakedPrincipal()
        );
        expect(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)).to.equal(0);
        expect(await avalancheYieldAdapter.hasStakedPrincipal()).to.be.false;

        // Harvest accrued yield, withdraw user's 100 AVAX, and collect fees before replacing adapter
        await avalancheYieldAdapter.harvestYield(AVAX);
        await f.withdrawToken(portfolioSub, trader1, AVAX, 18, "100");
        await portfolioMain.collectBridgeFees([AVAX]);
        debugLog("15.3 Harvested yield, withdrew 100 AVAX & collected fees -> pmIdle:", fmt(await ethers.provider.getBalance(portfolioMain.address)));
        expect(await ethers.provider.getBalance(portfolioMain.address)).to.equal(0);

        // Idempotent setYieldAdapter(same) + replacement adapter swap
        await portfolioMain.setYieldAdapter(avalancheYieldAdapter.address);
        await portfolioMain.setYieldAdapter(replacementAdapter.address);
        await portfolioMain.setYieldAdapter(avalancheYieldAdapter.address);
        debugLog("15.3b Swapped yieldAdapter to replacement and back -> active:", await portfolioMain.yieldAdapter());

        // 2. Verify 6-decimal maxDust = 10 raw units (10 succeeds, 11 reverts with YieldWithdrawalShortfall)
        const usdc = await f.deployMockToken("USDC", 6);
        const USDC = Utils.fromUtf8("USDC");
        await f.addToken(portfolioMain, portfolioSub, usdc, 0.5);
        const mockQiUsdc = await f.addAvalancheBenqiMarket(portfolioMain, avalancheYieldAdapter, usdc, "BENQI USDC", "qiUSDC", 10000);

        const stakeAmt = Utils.parseUnits("100", 6);
        await usdc.mint(portfolioMain.address, stakeAmt);
        await avalancheYieldAdapter.rebalanceYield(USDC);
        debugLog("15.4 Rebalanced 100 USDC (10000 bps) -> staked:", fmt(await avalancheYieldAdapter.principalStaked(usdc.address), 6));
        expect(await avalancheYieldAdapter.principalStaked(usdc.address)).to.equal(stakeAmt);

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

        // 11-unit shortfall > maxDust (10) -> reverts with YieldWithdrawalShortfall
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
        debugLog("15.5 Testing 11-unit USDC shortfall (> maxDust=10) -> expect YieldWithdrawalShortfall");
        await expect(portfolioMain.processXFerPayload(withdrawUsdc))
            .to.be.revertedWithCustomError(portfolioMain, "YieldWithdrawalShortfall");

        // 10-unit shortfall == maxDust (10) with 0 bridgeFeeCollected -> succeeds and pays out (stakeAmt - 10)
        await ethers.provider.send("hardhat_setStorageAt", [
            mockQiUsdc.address,
            slotKey,
            ethers.utils.hexZeroPad(stakeAmt.sub(10).toHexString(), 32),
        ]);
        const balBefore = await usdc.balanceOf(trader1.address);
        await portfolioMain.processXFerPayload(withdrawUsdc);
        const usdcPaid = (await usdc.balanceOf(trader1.address)).sub(balBefore);
        debugLog("15.6 6-decimal USDC paid out w/ 10-unit dust & 0 fees:", fmt(usdcPaid, 6));
        expect(usdcPaid).to.equal(stakeAmt.sub(10));
    });

    it("Should validate fundBridgeFeeBuffer, creditYieldToBridgeFees guards, setYieldStakeBps approval lifecycle, and native restriction", async () => {
        debugLog("\n=== [PM Test 16] fundBridgeFeeBuffer, creditYieldToBridgeFees & setYieldStakeBps Lifecycle ===");
        const usdt = await f.deployMockToken("USDT", 18);
        const USDT = Utils.fromUtf8("USDT");
        await f.addToken(portfolioMain, portfolioSub, usdt, 0.5);

        // 1. creditYieldToBridgeFees validation guards when called by yieldAdapter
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
        debugLog("16.1 Verified creditYieldToBridgeFees validation guards");

        // 2. fundBridgeFeeBuffer access control, native & ERC-20 buffer funding, and dust coverage
        await expect(
            portfolioMain.connect(trader1).fundBridgeFeeBuffer(AVAX, Utils.toWei("1"), { value: Utils.toWei("1") })
        ).to.be.revertedWith(/AccessControl:/);
        await expect(
            portfolioMain.fundBridgeFeeBuffer(Utils.fromUtf8("UNKNOWN"), 100)
        ).to.be.revertedWithCustomError(portfolioMain, "TokenNotSupported");
        await expect(
            portfolioMain.fundBridgeFeeBuffer(AVAX, 0)
        ).to.be.revertedWithCustomError(portfolioMain, "TokenNotSupported");
        await expect(
            portfolioMain.fundBridgeFeeBuffer(AVAX, 100, { value: 50 })
        ).to.be.revertedWithCustomError(portfolioMain, "InsufficientNativeBridgeFee");
        await expect(
            portfolioMain.fundBridgeFeeBuffer(USDT, 100, { value: 1 })
        ).to.be.revertedWithCustomError(portfolioMain, "InsufficientNativeBridgeFee");

        await expect(portfolioMain.fundBridgeFeeBuffer(AVAX, Utils.toWei("0.5"), { value: Utils.toWei("0.5") }))
            .to.emit(portfolioMain, "BridgeFeesCredited")
            .withArgs(AVAX, owner.address, Utils.toWei("0.5"));
        debugLog("16.2 Funded native AVAX bridgeFeeCollected ->", fmt(await portfolioMain.bridgeFeeCollected(AVAX)));
        expect(await portfolioMain.bridgeFeeCollected(AVAX)).to.equal(Utils.toWei("0.5"));

        await usdt.mint(owner.address, Utils.toWei("5"));
        await usdt.connect(owner).approve(portfolioMain.address, Utils.toWei("5"));
        await expect(portfolioMain.fundBridgeFeeBuffer(USDT, Utils.toWei("5")))
            .to.emit(portfolioMain, "BridgeFeesCredited")
            .withArgs(USDT, owner.address, Utils.toWei("5"));
        debugLog("16.3 Funded ERC-20 USDT bridgeFeeCollected ->", fmt(await portfolioMain.bridgeFeeCollected(USDT)));
        expect(await portfolioMain.bridgeFeeCollected(USDT)).to.equal(Utils.toWei("5"));

        // 3. setYieldStakeBps approval lifecycle (adapter unset vs set, repeated >0, and 0 revocation)
        await f.addAvalancheBenqiMarket(portfolioMain, avalancheYieldAdapter, usdt, "BENQI USDT", "qiUSDT", 8000);
        expect(await usdt.allowance(portfolioMain.address, avalancheYieldAdapter.address)).to.equal(ethers.constants.MaxUint256);
        await portfolioMain.setYieldStakeBps(USDT, 9000); // already >0 allowance branch
        expect(await usdt.allowance(portfolioMain.address, avalancheYieldAdapter.address)).to.equal(ethers.constants.MaxUint256);
        await portfolioMain.setYieldStakeBps(USDT, 0); // revoke to 0
        expect(await usdt.allowance(portfolioMain.address, avalancheYieldAdapter.address)).to.equal(0);
        await portfolioMain.setYieldStakeBps(USDT, 0); // already 0 allowance branch
        expect(await usdt.allowance(portfolioMain.address, avalancheYieldAdapter.address)).to.equal(0);

        await portfolioMain.setYieldAdapter(ethers.constants.AddressZero);
        await portfolioMain.setYieldStakeBps(USDT, 8000); // adapter == address(0) branch
        expect(await usdt.allowance(portfolioMain.address, avalancheYieldAdapter.address)).to.equal(0);
        await portfolioMain.setYieldAdapter(avalancheYieldAdapter.address);
        await portfolioMain.setYieldStakeBps(USDT, 8000);
        debugLog("16.4 Verified setYieldStakeBps ERC-20 allowance lifecycle ->", (await usdt.allowance(portfolioMain.address, avalancheYieldAdapter.address)).toString());
        expect(await usdt.allowance(portfolioMain.address, avalancheYieldAdapter.address)).to.equal(ethers.constants.MaxUint256);

        // 4. Native restriction blocks both setYieldStakeBps(AVAX) and fundBridgeFeeBuffer(AVAX)
        const restrictedSlot = await enableNativeDepositsRestricted();
        debugLog("16.5 Enabled nativeDepositsRestricted=true at slot:", restrictedSlot);

        await expect(portfolioMain.setYieldStakeBps(AVAX, 5000))
            .to.be.revertedWithCustomError(portfolioMain, "NativeDepositsNotSupported");
        await expect(portfolioMain.fundBridgeFeeBuffer(AVAX, 100, { value: 100 }))
            .to.be.revertedWithCustomError(portfolioMain, "NativeDepositsNotSupported");
        debugLog("16.6 Verified setYieldStakeBps(AVAX) & fundBridgeFeeBuffer(AVAX) revert under nativeDepositsRestricted");
    });

    it("Should isolate <=idle withdrawals from external pool reverts/illiquidity and revert cleanly on unpayable shortfall for retry", async () => {
        markSyntheticDriftTest(); // Direct processXFerPayload & storage-patched route target intentionally diverge from Subnet
        debugLog("\n=== [PM Test 17] Idle-First Isolation Against Broken/Illiquid Pools & Clean Shortfall Retry ===");
        await f.depositNative(portfolioMain, trader1, "100");
        await avalancheYieldAdapter.rebalanceYield(AVAX);
        const stakedBefore = await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero);
        expect(stakedBefore).to.equal(Utils.toWei("80"));
        debugLog("17.1 Deposited 100 AVAX & rebalanced -> staked:", fmt(stakedBefore), "| idle:", fmt(await ethers.provider.getBalance(portfolioMain.address)));

        // 1. Force MockQiAvax redeemUnderlying to revert (`RedeemFailed(1)`):
        //    - Withdrawal of 25 AVAX (> idle 20 AVAX -> shortfall = 5 AVAX) propagates `RedeemFailed(1)` cleanly so
        //      the cross-chain bridge message stays unconsumed for retry!
        await ethers.provider.send("hardhat_setBalance", [mockQiAvax.address, Utils.toWei("40").toHexString()]);
        await mockQiAvax.setMockRedeemErrorCode(1);
        await portfolioMain.grantRole(await portfolioMain.PORTFOLIO_BRIDGE_ROLE(), owner.address);

        const withdraw25 = {
            nonce: 0,
            transaction: 0, // Tx.WITHDRAW
            trader: Utils.addressToBytes32(trader1.address),
            symbol: AVAX,
            quantity: Utils.toWei("25"),
            timestamp: BigNumber.from(await f.latestTime()),
            customdata: Utils.emptyCustomData(),
        };
        debugLog("17.2 Testing 25 AVAX withdraw (shortfall=5) with broken pool -> expect RedeemFailed(1)");
        await expect(portfolioMain.processXFerPayload(withdraw25))
            .to.be.revertedWithCustomError(avalancheYieldAdapter, "RedeemFailed")
            .withArgs(1);

        // 2. Withdraw 10 AVAX (<= idle 20 AVAX -> shortfall = 0) while pool redemptions are broken:
        //    FIFO idle-first makes ZERO external calls to the broken adapter/pool and settles immediately!
        await portfolioMain.processXFerPayload({
            ...withdraw25,
            nonce: 1,
            quantity: Utils.toWei("10"),
        });
        debugLog("17.3 After 10 AVAX <=idle withdraw w/ broken pool -> idle:", fmt(await ethers.provider.getBalance(portfolioMain.address)));
        expect(await ethers.provider.getBalance(portfolioMain.address)).to.equal(Utils.toWei("10"));
        expect(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)).to.equal(Utils.toWei("80"));
        await mockQiAvax.setMockRedeemErrorCode(0);

        // 3. Zero pool cash (`poolLiq = 0`):
        //    3a. Withdraw 2 AVAX (<= idle 10): settles from idle with zero external calls
        await ethers.provider.send("hardhat_setBalance", [mockQiAvax.address, "0x0"]);
        await portfolioMain.processXFerPayload({
            ...withdraw25,
            nonce: 2,
            quantity: Utils.toWei("2"),
        });
        expect(await ethers.provider.getBalance(portfolioMain.address)).to.equal(Utils.toWei("8"));

        //    3b. Withdraw > idle (95 AVAX > idle 8) with 0 pool cash reverts directly in `onWithdraw` (`MockQiAvax: native transfer failed`)
        //        so the cross-chain withdrawal payload stays unconsumed for retry once pool cash returns!
        await expect(
            portfolioMain.processXFerPayload({
                ...withdraw25,
                nonce: 3,
                quantity: Utils.toWei("95"),
            })
        ).to.be.revertedWith("MockQiAvax: native transfer failed");

        // 4. Even if ERC-20 route target is completely bricked/reverting, `<= idle` withdrawals never touch the adapter
        const usdt = await f.deployMockToken("USDT", 18);
        const USDT = Utils.fromUtf8("USDT");
        await f.addToken(portfolioMain, portfolioSub, usdt, 0.5);
        await f.addAvalancheBenqiMarket(portfolioMain, avalancheYieldAdapter, usdt, "BENQI USDT", "qiUSDT", 8000);
        await usdt.mint(portfolioMain.address, Utils.toWei("100"));
        await avalancheYieldAdapter.rebalanceYield(USDT);
        expect(await avalancheYieldAdapter.principalStaked(usdt.address)).to.equal(Utils.toWei("80"));

        for (let slot = 0; slot <= 320; slot++) {
            const baseKey = ethers.utils.solidityKeccak256(["uint256", "uint256"], [usdt.address, slot]);
            const v0 = await ethers.provider.getStorageAt(avalancheYieldAdapter.address, baseKey);
            if (BigNumber.from(v0).gt(0)) {
                const routeCheck = await avalancheYieldAdapter.tokenRoutes(usdt.address);
                if (v0.toLowerCase().includes(routeCheck.target.toLowerCase().slice(2))) {
                    const packed = ethers.utils.hexZeroPad(
                        BigNumber.from(portfolioSub.address).shl(8).or(routeCheck.venue).toHexString(),
                        32
                    );
                    await ethers.provider.send("hardhat_setStorageAt", [avalancheYieldAdapter.address, baseKey, packed]);
                    if ((await avalancheYieldAdapter.tokenRoutes(usdt.address)).target === portfolioSub.address) {
                        debugLog("17.4 Patched tokenRoutes[USDT].target to reverting contract at slot:", slot);
                        break;
                    }
                    await ethers.provider.send("hardhat_setStorageAt", [avalancheYieldAdapter.address, baseKey, v0]);
                }
            }
        }

        await portfolioMain.processXFerPayload({
            nonce: 4,
            transaction: 0,
            trader: Utils.addressToBytes32(trader1.address),
            symbol: USDT,
            quantity: Utils.toWei("5"),
            timestamp: BigNumber.from(await f.latestTime()),
            customdata: Utils.emptyCustomData(),
        });
        expect(await usdt.balanceOf(portfolioMain.address)).to.equal(Utils.toWei("15"));

        // 5. Restore 5 AVAX cash in mockQiAvax (idle = 8 AVAX, staked = 80 AVAX):
        //    - Admin emergency rescue (`setYieldStakeBps(0)` + `pause` + `withdrawPrincipalToPortfolio`) rescues all 5 AVAX
        //      into PortfolioMain (`idle = 13 AVAX`), allowing a 13 AVAX withdrawal to settle 100% from idle!
        await ethers.provider.send("hardhat_setBalance", [mockQiAvax.address, Utils.toWei("5").toHexString()]);
        await portfolioMain.setYieldStakeBps(AVAX, 0);
        await avalancheYieldAdapter.pause();
        await avalancheYieldAdapter.withdrawPrincipalToPortfolio(ethers.constants.AddressZero);
        expect(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)).to.equal(Utils.toWei("75"));
        expect(await ethers.provider.getBalance(portfolioMain.address)).to.equal(Utils.toWei("13"));

        await portfolioMain.processXFerPayload({
            ...withdraw25,
            nonce: 5,
            quantity: Utils.toWei("13"),
        });
        expect(await ethers.provider.getBalance(portfolioMain.address)).to.equal(0);
        await avalancheYieldAdapter.unpause();
        debugLog("17.5 Verified admin partial liquidity rescue + idle payout while adapter paused");
    });

    it("Should revert with AirdropRequiresPositivePayout when GASAIRDROP is set and dust tolerance reduces payout to zero", async () => {
        debugLog("\n=== [PM Test 18] AirdropRequiresPositivePayout & Zero-Payout Dust Settlement ===");
        const usdc = await f.deployMockToken("USDC", 6);
        const USDC = Utils.fromUtf8("USDC");
        await f.addToken(portfolioMain, portfolioSub, usdc, 0.5);
        const mockQiUsdc = await f.addAvalancheBenqiMarket(portfolioMain, avalancheYieldAdapter, usdc, "BENQI USDC", "qiUSDC", 10000);

        const tinyStake = BigNumber.from(10);
        await usdc.mint(portfolioMain.address, tinyStake);
        await avalancheYieldAdapter.rebalanceYield(USDC);
        debugLog("18.1 Rebalanced 10 raw USDC -> staked:", (await avalancheYieldAdapter.principalStaked(usdc.address)).toString());
        expect(await avalancheYieldAdapter.principalStaked(usdc.address)).to.equal(tinyStake);

        const expectedHex = ethers.utils.hexZeroPad(tinyStake.toHexString(), 32);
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
            ethers.constants.HashZero,
        ]);

        await portfolioMain.grantRole(await portfolioMain.PORTFOLIO_BRIDGE_ROLE(), owner.address);

        const airdropCustomData = "0x01" + "00".repeat(17);
        const withdrawWithAirdrop = {
            nonce: 0,
            transaction: 0, // Tx.WITHDRAW
            trader: Utils.addressToBytes32(trader1.address),
            symbol: USDC,
            quantity: tinyStake,
            timestamp: BigNumber.from(await f.latestTime()),
            customdata: airdropCustomData,
        };
        debugLog("18.2 Testing 10-unit USDC withdraw w/ GASAIRDROP & 0 liquidity -> expect AirdropRequiresPositivePayout");
        await expect(portfolioMain.processXFerPayload(withdrawWithAirdrop))
            .to.be.revertedWithCustomError(portfolioMain, "AirdropRequiresPositivePayout");

        const withdrawWithoutAirdrop = {
            ...withdrawWithAirdrop,
            nonce: 1,
            customdata: Utils.emptyCustomData(),
        };
        await portfolioMain.processXFerPayload(withdrawWithoutAirdrop);
        debugLog("18.3 Without GASAIRDROP -> 0-payout dust settlement succeeded | staked:", (await avalancheYieldAdapter.principalStaked(usdc.address)).toString());
        expect(await avalancheYieldAdapter.principalStaked(usdc.address)).to.equal(0);
    });

    it("Should refund native truncation dust before bridging and allow keeper rebalance when l1Decimals < decimals", async () => {
        debugLog("\n=== [PM Test 19] Native Truncation Dust Refund & Keeper Rebalance (l1Decimals < decimals) ===");
        await portfolioMain.pause();
        await portfolioMain.removeToken(AVAX, srcChainListOrgId);
        await portfolioMain.unpause();

        await portfolioMain.addToken(AVAX, ethers.constants.AddressZero, 18, 6, "0", Utils.parseUnits("0.01", 18));
        await portfolioMain.setYieldStakeBps(AVAX, 8000);

        const dust = BigNumber.from("123456789123");
        const depositWithDust = Utils.parseUnits("10", 18).add(dust);
        const bf = await portfolioMain.getNativeBridgeFee(0);
        const traderBalBefore = await ethers.provider.getBalance(trader1.address);

        const tx = await portfolioMain.connect(trader1).depositNative(trader1.address, 0, {
            value: depositWithDust.add(bf),
        });
        const receipt = await tx.wait();
        const gasPaid = receipt.gasUsed.mul(receipt.effectiveGasPrice);
        const traderBalAfter = await ethers.provider.getBalance(trader1.address);

        // Trader spent truncated 10 AVAX + bridge fee + gas (truncation dust was refunded)
        expect(traderBalBefore.sub(traderBalAfter)).to.equal(Utils.parseUnits("10", 18).add(bf).add(gasPaid));
        expect(await ethers.provider.getBalance(portfolioMain.address)).to.equal(Utils.parseUnits("10", 18));
        expect(await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero)).to.equal(0);
        debugLog("19.1 Truncated native deposit refunded dust -> pmIdle:", fmt(await ethers.provider.getBalance(portfolioMain.address)));

        // Keeper rebalance stakes exact 8.0 AVAX and leaves 2.0 AVAX idle
        await avalancheYieldAdapter.rebalanceYield(AVAX);
        const staked = await avalancheYieldAdapter.principalStaked(ethers.constants.AddressZero);
        const pmIdle = await ethers.provider.getBalance(portfolioMain.address);
        debugLog("19.2 After keeper rebalanceYield(AVAX) -> staked:", fmt(staked), "| pmIdle:", fmt(pmIdle));
        expect(staked).to.equal(Utils.parseUnits("8", 18));
        expect(pmIdle).to.equal(Utils.parseUnits("2", 18));
    });

    it("Should cover remaining uncovered lines and branches in PortfolioMain (ZeroAddress, partial/full fee dust cover, AccessControl, and nonReentrant including fundBridgeFeeBuffer)", async () => {
        debugLog("\n=== [PM Test 20] Full Coverage Sweep for PortfolioMain ===");

        // 1. AccessControl on setBannedAccounts & paused deposit guards
        await expect(
            portfolioMain.connect(trader1).setBannedAccounts(trader1.address)
        ).to.be.revertedWith(/AccessControl:/);

        await portfolioMain.pause();
        await expect(
            portfolioMain.connect(trader1).depositNative(trader1.address, 0, { value: Utils.toWei("1") })
        ).to.be.revertedWith("Pausable: paused");
        await expect(
            portfolioMain.connect(trader1).depositToken(trader1.address, AVAX, Utils.toWei("1"), 0)
        ).to.be.revertedWith("Pausable: paused");
        await portfolioMain.unpause();
        debugLog("20.1 Verified setBannedAccounts AccessControl & paused deposit guards");

        // 2. ZeroAddress guards in depositNative and depositToken
        const ON_BEHALF_ROLE = await portfolioMain.ON_BEHALF_ROLE();
        await portfolioMain.grantRole(ON_BEHALF_ROLE, owner.address);

        await expect(
            portfolioMain.connect(owner).depositNative(ethers.constants.AddressZero, 0, { value: Utils.toWei("1") })
        ).to.be.revertedWithCustomError(portfolioMain, "ZeroAddress");

        const usdt = await f.deployMockToken("USDT", 18);
        const USDT = Utils.fromUtf8("USDT");
        await f.addToken(portfolioMain, portfolioSub, usdt, 0.5);
        await usdt.mint(owner.address, Utils.toWei("10"));
        await usdt.approve(portfolioMain.address, Utils.toWei("10"));

        await expect(
            portfolioMain.connect(owner).depositToken(ethers.constants.AddressZero, USDT, Utils.toWei("1"), 0)
        ).to.be.revertedWithCustomError(portfolioMain, "ZeroAddress");
        debugLog("20.2 Verified ZeroAddress guards on depositNative & depositToken");

        // 3. `_ensureLiquidity` partial fee coverage (`0 < fees < dust`) and full fee coverage (`fees >= dust`) via fundBridgeFeeBuffer
        const usdc = await f.deployMockToken("USDC", 6);
        const USDC = Utils.fromUtf8("USDC");
        await f.addToken(portfolioMain, portfolioSub, usdc, 0.01);
        await f.addAvalancheBenqiMarket(portfolioMain, avalancheYieldAdapter, usdc, "BENQI USDC", "qiUSDC", 8000);

        await usdc.mint(owner.address, 30);
        await usdc.connect(owner).approve(portfolioMain.address, 30);

        const usdcDustCtx: AuditAssetContext = {
            suite: "TestPortfolioMain :: PM Test 20",
            portfolioMain,
            portfolioSub,
            yieldAdapter: avalancheYieldAdapter,
            hostSymbol: USDC,
            underlyingAddress: usdc.address,
            decimals: 6,
            trader: trader1.address,
        };

        // (a) Partial fee coverage: 0 < fees (4) < dust (10) -> clears bridgeFeeCollected[USDC] to 0 and pays 4 raw units!
        await auditStep("20.3a-1 Admin fundBridgeFeeBuffer(USDC, 4 raw)", usdcDustCtx, async () =>
            portfolioMain.fundBridgeFeeBuffer(USDC, 4)
        );
        await portfolioMain.grantRole(await portfolioMain.PORTFOLIO_BRIDGE_ROLE(), owner.address);

        const traderUsdcBefore1 = await usdc.balanceOf(trader1.address);
        await auditStep("20.3a-2 Partial fee-buffer dust cover (fees=4 < dust=10 -> pays 4 raw)", usdcDustCtx, async () =>
            portfolioMain.processXFerPayload({
                nonce: 201,
                transaction: 0, // Tx.WITHDRAW
                trader: Utils.addressToBytes32(trader1.address),
                symbol: USDC,
                quantity: BigNumber.from(10),
                timestamp: BigNumber.from(await f.latestTime()),
                customdata: Utils.emptyCustomData(),
            })
        );
        expect(await portfolioMain.bridgeFeeCollected(USDC)).to.equal(0);
        expect((await usdc.balanceOf(trader1.address)).sub(traderUsdcBefore1)).to.equal(4);

        // (b) Full fee coverage: fees (12) >= dust (10) -> deducts 10 from bridgeFeeCollected[USDC] (leaving 2) and pays full 10 raw units!
        await auditStep("20.3b-1 Admin fundBridgeFeeBuffer(USDC, 12 raw)", usdcDustCtx, async () =>
            portfolioMain.fundBridgeFeeBuffer(USDC, 12)
        );
        const traderUsdcBefore2 = await usdc.balanceOf(trader1.address);
        await auditStep("20.3b-2 Full fee-buffer dust cover (fees=12 >= dust=10 -> pays 10 raw, remFees=2)", usdcDustCtx, async () =>
            portfolioMain.processXFerPayload({
                nonce: 202,
                transaction: 0, // Tx.WITHDRAW
                trader: Utils.addressToBytes32(trader1.address),
                symbol: USDC,
                quantity: BigNumber.from(10),
                timestamp: BigNumber.from(await f.latestTime()),
                customdata: Utils.emptyCustomData(),
            })
        );
        expect(await portfolioMain.bridgeFeeCollected(USDC)).to.equal(2);
        expect((await usdc.balanceOf(trader1.address)).sub(traderUsdcBefore2)).to.equal(10);

        // 4. Cover all 5 `nonReentrant` (`E`) branches on depositNative, depositToken, processXFerPayload, collectBridgeFees, and fundBridgeFeeBuffer
        const dummyXfer = {
            nonce: 999,
            transaction: 0,
            trader: Utils.addressToBytes32(trader1.address),
            symbol: AVAX,
            quantity: BigNumber.from(1),
            timestamp: BigNumber.from(await f.latestTime()),
            customdata: Utils.emptyCustomData(),
        };
        const reentrantCalldatas = [
            portfolioMain.interface.encodeFunctionData("depositNative", [trader1.address, 0]),
            portfolioMain.interface.encodeFunctionData("depositToken", [trader1.address, USDT, 1, 0]),
            portfolioMain.interface.encodeFunctionData("processXFerPayload", [dummyXfer]),
            portfolioMain.interface.encodeFunctionData("collectBridgeFees", [[USDC]]),
            portfolioMain.interface.encodeFunctionData("fundBridgeFeeBuffer", [AVAX, 1]),
        ].map((hex) => hex.slice(2).toLowerCase());

        const pmClean = portfolioMain.address.slice(2).toLowerCase();
        const blockSize = 44;
        let dataOffset = reentrantCalldatas.length * blockSize + 1;
        let blocksHex = "";
        for (const cd of reentrantCalldatas) {
            const lenHex = (cd.length / 2).toString(16).padStart(4, "0");
            const offHex = dataOffset.toString(16).padStart(4, "0");
            blocksHex += `61${lenHex}61${offHex}6000396000600061${lenHex}6000600073${pmClean}5af150`;
            dataOffset += cd.length / 2;
        }
        const runtimeHex = blocksHex + "00" + reentrantCalldatas.join("");
        const rtLenHex = (runtimeHex.length / 2).toString(16).padStart(4, "0");
        const initCode = `0x61${rtLenHex}600e60003961${rtLenHex}6000f3${runtimeHex}`;

        const deployTx = await owner.sendTransaction({ data: initCode });
        const probeAddr = (await deployTx.wait()).contractAddress;

        const bf = await portfolioMain.getNativeBridgeFee(0);
        await portfolioMain.pause();
        await portfolioMain.removeToken(AVAX, srcChainListOrgId);
        await portfolioMain.unpause();
        await portfolioMain.addToken(AVAX, ethers.constants.AddressZero, 18, 6, "0", Utils.parseUnits("0.01", 18));

        await portfolioMain.connect(owner).depositNative(probeAddr, 0, {
            value: Utils.parseUnits("2", 18).add(1).add(bf),
        });
        expect(await ethers.provider.getBalance(probeAddr)).to.equal(1);
        debugLog("20.4 Full coverage sweep completed (probe received 1 wei after 5 blocked reentrant calls)");
    });

    it("Should enforce whenPaused and DEFAULT_ADMIN_ROLE modifiers on removeToken", async () => {
        debugLog("\n=== [PM Test 21] Portfolio.removeToken Modifier Coverage ===");
        const tmpToken = await f.deployMockToken("TMP", 18);
        const TMP = Utils.fromUtf8("TMP");
        await portfolioMain.addToken(TMP, tmpToken.address, 18, 18, "0", Utils.toWei("0.5"));

        // 1. Unpaused call -> hits `whenPaused` revert branch
        await expect(portfolioMain.removeToken(TMP, srcChainListOrgId))
            .to.be.revertedWith("Pausable: not paused");
        debugLog("21.1 Unpaused removeToken(TMP) reverted with Pausable: not paused");

        // 2. Paused non-admin call -> hits `onlyRole(DEFAULT_ADMIN_ROLE)` revert branch
        await portfolioMain.pause();
        await expect(portfolioMain.connect(trader1).removeToken(TMP, srcChainListOrgId))
            .to.be.revertedWith(/AccessControl:/);
        debugLog("21.2 Non-admin removeToken(TMP) while paused reverted with AccessControl");

        // 3. Paused admin call -> succeeds
        await portfolioMain.removeToken(TMP, srcChainListOrgId);
        await portfolioMain.unpause();
        debugLog("21.3 Admin removeToken(TMP) while paused succeeded");
    });
});
