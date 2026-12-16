/**
 * Dexalot AaveYieldAdapter (Unified Aave V3 + Aave V4 Per-Token Router) Test Suite
 *
 * Tests AaveYieldAdapter on non-Avalanche chains (e.g., Arbitrum One, Base, BNB Chain, Monad):
 *   - Deploying with Aave V3 only (`defaultAaveV4Spoke == address(0)`) when V4 is not available yet,
 *     and enabling V4 later via `setDefaultAaveV4Spoke` without a proxy upgrade.
 *   - Deploying with Aave V4 only (`addressesProvider == address(0)`) and enabling V3 later via `setAaveV3Provider`.
 *   - Simultaneous per-token routing (`WETH -> Venue.AAVE_V3`, `USDT -> Venue.AAVE_V4`) on the same host chain.
 *   - Venue switching (`AAVE_V3 <-> AAVE_V4`), `principalStaked == 0` guard, `isAToken` / `supportedATokens` sync,
 *     Aave V3 incentive claiming (`claimAndSweepRewards`, `claimReward`), and rounding-dust `type(uint256).max` fallbacks.
 */

import Utils from "./utils";
import { SignerWithAddress } from "@nomiclabs/hardhat-ethers/signers";
import {
    AaveYieldAdapter,
    InventoryManager,
    MockAaveV3Pool,
    MockAaveV4Hub,
    MockAaveV4Spoke,
    MockPoolAddressesProvider,
    MockToken,
    MockWrappedToken,
    PortfolioMain,
    PortfolioSub,
} from "../typechain-types";
import * as f from "./MakeTestSuite";
import {
    auditStep,
    AuditAssetContext,
    markSyntheticDriftTest,
    registerGlobalInvariantHooks,
} from "./helpers/AuditTracer";
import { expect } from "chai";
import { ethers, upgrades } from "hardhat";
import { BigNumber } from "ethers";

describe("AaveYieldAdapter (Unified Aave V3 + Aave V4 Router)", () => {
    let portfolioArb: PortfolioMain;
    let portfolioSub: PortfolioSub;
    let inventoryManager: InventoryManager;
    let arbChainListOrgId: number;

    let aaveYieldAdapter: AaveYieldAdapter;
    let mockAavePool: MockAaveV3Pool;
    let addressesProvider: MockPoolAddressesProvider;
    let mockAaveV4Hub: MockAaveV4Hub;
    let mockAaveV4Spoke: MockAaveV4Spoke;
    let weth: MockWrappedToken;
    let aWeth: MockToken;
    let usdt: MockToken;
    let usdtReserveId: BigNumber;

    let owner: SignerWithAddress;
    let trader1: SignerWithAddress;
    let treasurySafe: SignerWithAddress;

    const token_decimals = 6;
    const WETH = Utils.fromUtf8("WETH");
    const ETH = Utils.fromUtf8("ETH");
    const USDT = Utils.fromUtf8("USDT");

    before(async function () {
        const acc = await f.getAccounts();
        owner = acc.owner;
        trader1 = acc.trader1;
        treasurySafe = acc.treasurySafe;
    });

    beforeEach(async function () {
        const mc = await f.deployCompleteMultiChainPortfolio(true);
        portfolioArb = mc.portfolioArb.portfolioMain;
        portfolioSub = mc.portfolioSub;
        inventoryManager = mc.inventoryManager;
        arbChainListOrgId = f.getChains().arbitrumChain.chainListOrgId;

        // Deploy fresh unified AaveYieldAdapter (V3 + V4 enabled) on Arbitrum
        await portfolioArb.setYieldStakeBps(WETH, 0);
        const unified = await f.deployAaveYieldAdapter(mc.portfolioArb, {
            enableV3: true,
            enableV4: true,
            defaultWethVenue: "V3",
        });

        aaveYieldAdapter = unified.aaveYieldAdapter;
        mockAavePool = unified.mockAavePool!;
        addressesProvider = unified.addressesProvider!;
        mockAaveV4Hub = unified.mockAaveV4Hub!;
        mockAaveV4Spoke = unified.mockAaveV4Spoke!;
        weth = unified.weth;

        await portfolioArb.setBridgeParam(WETH, 0, Utils.toWei("0.01"), false);
        await portfolioArb.setYieldStakeBps(WETH, 8000);
        const aWethAddr = (await mockAavePool.getReserveData(weth.address)).aTokenAddress;
        aWeth = await ethers.getContractAt("MockToken", aWethAddr);

        // Register 6-decimal USDT routed to Aave V4 Spoke/Hub on the exact same adapter
        usdt = await f.deployMockToken("USDT", token_decimals);
        await f.addToken(portfolioArb, portfolioSub, usdt, 0.5, 0, true, 0, "USDT");
        await mockAaveV4Spoke.initReserve(usdt.address);
        usdtReserveId = await mockAaveV4Spoke.tokenToReserveId(usdt.address);
        await aaveYieldAdapter.setAaveV4Token(usdt.address);
        await portfolioArb.setYieldStakeBps(USDT, 8000);
    });

    registerGlobalInvariantHooks(() => ({
        label: "ARB-UNIFIED-AAVE-V3-V4",
        portfolioMain: portfolioArb,
        inventoryManager,
        yieldAdapter: aaveYieldAdapter,
        chainListOrgId: arbChainListOrgId,
    }));

    const wethCtx = (traderAddr = trader1.address): AuditAssetContext => ({
        portfolioMain: portfolioArb,
        portfolioSub,
        inventoryManager,
        yieldAdapter: aaveYieldAdapter,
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
        yieldAdapter: aaveYieldAdapter,
        hostSymbol: USDT,
        subSymbol: USDT,
        symbolId: Utils.fromUtf8("USDT" + arbChainListOrgId),
        underlyingAddress: usdt.address,
        decimals: token_decimals,
        trader: traderAddr,
    });

    it("Should deploy cleanly in Aave V3-only mode (when V4 is unsupported) and allow enabling Aave V4 later without proxy upgrade", async () => {
        const AaveYieldAdapterFactory = await ethers.getContractFactory("AaveYieldAdapter");

        // Re-init & zero-portfolioMain guards
        await expect(
            aaveYieldAdapter.initialize(portfolioArb.address, addressesProvider.address, mockAaveV4Spoke.address)
        ).to.be.reverted;
        await expect(
            upgrades.deployProxy(
                AaveYieldAdapterFactory,
                [ethers.constants.AddressZero, addressesProvider.address, ethers.constants.AddressZero],
                { kind: "transparent" }
            )
        ).to.be.revertedWithCustomError(aaveYieldAdapter, "ZeroAddress");

        // 1. Deploy V3-only (`_defaultAaveV4Spoke == address(0)`)
        const v3Only = (await upgrades.deployProxy(
            AaveYieldAdapterFactory,
            [portfolioArb.address, addressesProvider.address, ethers.constants.AddressZero],
            { kind: "transparent" }
        )) as AaveYieldAdapter;
        await v3Only.deployed();

        expect(await v3Only.supportsNative()).to.be.false;
        expect(await v3Only.aavePool()).to.equal(mockAavePool.address);
        expect(await v3Only.defaultAaveV4Spoke()).to.equal(ethers.constants.AddressZero);

        // Rejects native `address(0)` on ERC-20-only chains
        await expect(v3Only.setAaveV3Token(ethers.constants.AddressZero))
            .to.be.revertedWithCustomError(v3Only, "InvalidMarketConfiguration");

        // Rejects V4 calls until a V4 Spoke is configured
        await expect(v3Only.setAaveV4Token(usdt.address))
            .to.be.revertedWithCustomError(v3Only, "ZeroAddress");
        await expect(v3Only.setAaveV4Market(usdt.address, ethers.constants.AddressZero, 0))
            .to.be.revertedWithCustomError(v3Only, "ZeroAddress");

        // V3 works immediately
        await v3Only.setAaveV3Token(weth.address);
        expect((await v3Only.tokenRoutes(weth.address)).venue).to.equal(1); // Venue.AAVE_V3

        // Cannot replace Aave V3 provider while `supportedATokens` is non-empty
        await expect(v3Only.setAaveV3Provider(addressesProvider.address))
            .to.be.revertedWithCustomError(v3Only, "InvalidMarketConfiguration");

        // Later when Aave V4 launches on the chain, admin sets `defaultAaveV4Spoke` and configures V4 reserves
        await expect(v3Only.setDefaultAaveV4Spoke(ethers.constants.AddressZero))
            .to.be.revertedWithCustomError(v3Only, "ZeroAddress");
        await expect(v3Only.setDefaultAaveV4Spoke(mockAaveV4Spoke.address))
            .to.emit(v3Only, "DefaultAaveV4SpokeUpdated")
            .withArgs(mockAaveV4Spoke.address);
        await v3Only.setAaveV4Token(usdt.address);
        expect((await v3Only.tokenRoutes(usdt.address)).venue).to.equal(2); // Venue.AAVE_V4

        // 2. Deploy V4-only (`_addressesProvider == address(0)`) and wire V3 provider + IncentivesController later
        const MockRewardsFactory = await ethers.getContractFactory("MockAaveRewardsController");
        const mockRewards = await MockRewardsFactory.deploy();
        const MockProviderFactory = await ethers.getContractFactory("MockPoolAddressesProvider");
        const providerWithIncentives = await MockProviderFactory.deploy(mockAavePool.address, mockRewards.address);

        const v4Only = (await upgrades.deployProxy(
            AaveYieldAdapterFactory,
            [portfolioArb.address, ethers.constants.AddressZero, mockAaveV4Spoke.address],
            { kind: "transparent" }
        )) as AaveYieldAdapter;
        await v4Only.deployed();

        await expect(v4Only.setAaveV3Token(weth.address))
            .to.be.revertedWithCustomError(v4Only, "ZeroAddress");
        await expect(v4Only.setAaveV3Provider(providerWithIncentives.address))
            .to.emit(v4Only, "AaveV3ProviderUpdated")
            .withArgs(providerWithIncentives.address, mockAavePool.address);
        expect(await v4Only.rewardsController()).to.equal(mockRewards.address);
        await v4Only.setAaveV3Token(weth.address);
        expect(await v4Only.isTokenSupported(weth.address)).to.be.true;
    });

    it("Should simultaneously stake, harvest, rebalance, and redeem WETH on Aave V3 and USDT on Aave V4", async () => {
        const { arbitrumChain } = f.getChains();

        expect((await aaveYieldAdapter.tokenRoutes(weth.address)).venue).to.equal(1); // AAVE_V3
        expect((await aaveYieldAdapter.tokenRoutes(usdt.address)).venue).to.equal(2); // AAVE_V4

        // 1. Deposit 100 ETH (-> WETH) and 1,000 USDT (6d), then rebalance both at 80%
        await auditStep("Deposit 100 ETH -> idle WETH", wethCtx(), () =>
            f.depositNative(portfolioArb, trader1, "100")
        );
        await usdt.mint(trader1.address, Utils.parseUnits("1000", token_decimals));
        await auditStep("Deposit 1,000 USDT (6d)", usdtCtx(), () =>
            f.depositToken(portfolioArb, trader1, usdt, token_decimals, USDT, "1000")
        );

        await auditStep("Rebalance WETH -> Aave V3 (80%)", wethCtx(), () =>
            aaveYieldAdapter.rebalanceYield(WETH)
        );
        await auditStep("Rebalance USDT -> Aave V4 (80%)", usdtCtx(), () =>
            aaveYieldAdapter.rebalanceYield(USDT)
        );

        expect(await aaveYieldAdapter.principalStaked(weth.address)).to.equal(Utils.toWei("80"));
        expect(await aaveYieldAdapter.principalStaked(usdt.address)).to.equal(Utils.parseUnits("800", token_decimals));
        expect(await aaveYieldAdapter.callStatic.getTotalUnderlying(weth.address)).to.equal(Utils.toWei("80"));
        expect(await aaveYieldAdapter.callStatic.getTotalUnderlying(usdt.address)).to.equal(
            Utils.parseUnits("800", token_decimals)
        );

        // tokens sent straight to the aToken cannot be withdrawn, so they are not available liquidity
        await mockAavePool.setDonatedUnderlying(weth.address, Utils.toWei("1"));
        expect(await aaveYieldAdapter.getAvailableLiquidity(weth.address)).to.equal(Utils.toWei("79"));
        await mockAavePool.setDonatedUnderlying(weth.address, 0);

        // 2. Accrue & harvest yield on both Aave V3 (WETH) and Aave V4 (USDT)
        await weth.connect(owner).deposit({ value: Utils.toWei("2") });
        await weth.connect(owner).approve(mockAavePool.address, Utils.toWei("2"));
        await mockAavePool.connect(owner).accrueYield(weth.address, aaveYieldAdapter.address, Utils.toWei("2"));

        const usdtYield = Utils.parseUnits("15", token_decimals);
        await usdt.mint(owner.address, usdtYield);
        await usdt.connect(owner).approve(mockAaveV4Spoke.address, usdtYield);
        await mockAaveV4Spoke.connect(owner).accrueYield(usdt.address, aaveYieldAdapter.address, usdtYield);

        await auditStep("Harvest 2 WETH from Aave V3", wethCtx(), () =>
            aaveYieldAdapter.harvestYield(WETH)
        );
        await auditStep("Harvest 15 USDT from Aave V4", usdtCtx(), () =>
            aaveYieldAdapter.harvestYield(USDT)
        );

        expect(await portfolioArb.bridgeFeeCollected(WETH)).to.equal(Utils.toWei("2").sub(2));
        expect(await portfolioArb.bridgeFeeCollected(USDT)).to.equal(usdtYield.sub(2));

        // 3. Shortfall withdrawals across both venues
        await auditStep("Withdraw 60 ETH (20 idle + 40 Aave V3 shortfall)", wethCtx(), () =>
            f.withdrawTokenToDst(portfolioSub, trader1, ETH, 18, "60", arbitrumChain.chainListOrgId)
        );
        await auditStep("Withdraw 600 USDT (200 idle + 400 Aave V4 shortfall)", usdtCtx(), () =>
            f.withdrawTokenToDst(portfolioSub, trader1, USDT, token_decimals, "600", arbitrumChain.chainListOrgId)
        );

        expect(await aaveYieldAdapter.principalStaked(weth.address)).to.equal(Utils.toWei("40"));
        expect(await aaveYieldAdapter.principalStaked(usdt.address)).to.equal(Utils.parseUnits("400", token_decimals));
    });

    it("Should block switching venue while principalStaked > 0 and migrate WETH cleanly between Aave V3 and Aave V4", async () => {
        const wethV4ReserveId = await mockAaveV4Spoke.tokenToReserveId(weth.address);

        await f.depositNative(portfolioArb, trader1, "100");
        await aaveYieldAdapter.rebalanceYield(WETH);
        expect(await aaveYieldAdapter.principalStaked(weth.address)).to.equal(Utils.toWei("80"));
        expect(await aaveYieldAdapter.isAToken(aWeth.address)).to.be.true;

        // Cannot migrate WETH to Aave V4 or disable route while principalStaked > 0
        await expect(aaveYieldAdapter.setAaveV4Token(weth.address))
            .to.be.revertedWithCustomError(aaveYieldAdapter, "InvalidMarketConfiguration");
        await expect(aaveYieldAdapter.setAaveV4Market(weth.address, mockAaveV4Spoke.address, wethV4ReserveId))
            .to.be.revertedWithCustomError(aaveYieldAdapter, "InvalidMarketConfiguration");
        await expect(aaveYieldAdapter.disableTokenRoute(weth.address))
            .to.be.revertedWithCustomError(aaveYieldAdapter, "InvalidMarketConfiguration");

        // Unwind WETH -> switch V3 -> V4 -> cleans up `isAToken` & re-stakes into V4 Spoke!
        await aaveYieldAdapter.withdrawPrincipalToPortfolio(weth.address);
        await expect(aaveYieldAdapter.setAaveV4Market(weth.address, ethers.constants.AddressZero, wethV4ReserveId))
            .to.emit(aaveYieldAdapter, "TokenRouteUpdated")
            .withArgs(weth.address, 2, mockAaveV4Spoke.address, wethV4ReserveId);
        expect(await aaveYieldAdapter.isAToken(aWeth.address)).to.be.false;

        await aaveYieldAdapter.rebalanceYield(WETH);
        expect(await aaveYieldAdapter.principalStaked(weth.address)).to.equal(Utils.toWei("80"));
        expect(await mockAaveV4Spoke.getUserSuppliedAssets(wethV4ReserveId, aaveYieldAdapter.address)).to.equal(
            Utils.toWei("80")
        );

        // Cannot switch back V4 -> V3 while principalStaked > 0
        await expect(aaveYieldAdapter.setAaveV3Token(weth.address))
            .to.be.revertedWithCustomError(aaveYieldAdapter, "InvalidMarketConfiguration");

        // Unwind -> switch V4 -> V3 -> restores `isAToken`
        await aaveYieldAdapter.withdrawPrincipalToPortfolio(weth.address);
        await expect(aaveYieldAdapter.setAaveV3Token(weth.address))
            .to.emit(aaveYieldAdapter, "TokenRouteUpdated")
            .withArgs(weth.address, 1, aWeth.address, 0);
        expect(await aaveYieldAdapter.isAToken(aWeth.address)).to.be.true;
    });

    it("Should enforce paused-reserve checks, Aave V3 rewards claiming, sweepToken protection, and max-share rounding fallbacks", async () => {
        // 1. Paused Aave V3 reserve cannot be newly registered and reports 0 liquidity when paused mid-flight
        await mockAavePool.setReservePaused(weth.address, true);
        expect(await aaveYieldAdapter.getAvailableLiquidity(weth.address)).to.equal(0);
        const extraToken = await f.deployMockToken("EXTRA", 18);
        await mockAavePool.initReserve(extraToken.address, "Aave EXTRA", "aEXTRA", 18);
        await mockAavePool.setReservePaused(extraToken.address, true);
        await expect(aaveYieldAdapter.setAaveV3Token(extraToken.address))
            .to.be.revertedWithCustomError(aaveYieldAdapter, "InvalidMarketConfiguration");
        await mockAavePool.setReservePaused(weth.address, false);

        // 2. Aave V3 RewardsController claiming & sweepToken share protection
        const MockRewardsFactory = await ethers.getContractFactory("MockAaveRewardsController");
        const mockRewards = await MockRewardsFactory.deploy();
        await aaveYieldAdapter.setRewardsController(mockRewards.address);

        const arbReward = await f.deployMockToken("ARB", 18);
        await arbReward.mint(mockRewards.address, Utils.toWei("30"));
        await mockRewards.setRewardBalance(aaveYieldAdapter.address, arbReward.address, Utils.toWei("10"));
        await expect(aaveYieldAdapter.claimAndSweepRewards(treasurySafe.address))
            .to.emit(aaveYieldAdapter, "RewardsClaimedAndSwept")
            .withArgs(arbReward.address, treasurySafe.address, Utils.toWei("10"));

        await mockRewards.setRewardBalance(aaveYieldAdapter.address, arbReward.address, Utils.toWei("20"));
        await expect(
            aaveYieldAdapter.claimReward([aWeth.address], arbReward.address, ethers.constants.MaxUint256, treasurySafe.address)
        )
            .to.emit(aaveYieldAdapter, "RewardsClaimedAndSwept")
            .withArgs(arbReward.address, treasurySafe.address, Utils.toWei("20"));

        await expect(aaveYieldAdapter.sweepToken(aWeth.address, treasurySafe.address))
            .to.be.revertedWithCustomError(aaveYieldAdapter, "InvalidMarketConfiguration");

        // 3. Exercise type(uint256).max rounding-dust fallback on both Aave V3 (WETH) and Aave V4 (USDT)
        await f.depositNative(portfolioArb, trader1, "100");
        await usdt.mint(trader1.address, Utils.parseUnits("1000", token_decimals));
        await f.depositToken(portfolioArb, trader1, usdt, token_decimals, USDT, "1000");
        await aaveYieldAdapter.rebalanceYield(WETH);
        await aaveYieldAdapter.rebalanceYield(USDT);

        await mockAavePool.setBurnExtraOnWithdraw(weth.address, 1);
        await aaveYieldAdapter.withdrawPrincipalToPortfolio(weth.address);
        await mockAavePool.setBurnExtraOnWithdraw(weth.address, 0);
        expect(await aaveYieldAdapter.principalStaked(weth.address)).to.equal(0);

        await mockAaveV4Spoke.setRevertFiniteWithdraw(usdtReserveId, true);
        await aaveYieldAdapter.withdrawPrincipalToPortfolio(usdt.address);
        await mockAaveV4Spoke.setRevertFiniteWithdraw(usdtReserveId, false);
        expect(await aaveYieldAdapter.principalStaked(usdt.address)).to.equal(0);
    });

    it("Should cover all AaveYieldAdapter admin, rewards, idempotent/unconfigured route, and zero-withdraw branches", async () => {
        markSyntheticDriftTest();
        const AaveYieldAdapterFactory = await ethers.getContractFactory("AaveYieldAdapter");
        const MockProviderFactory = await ethers.getContractFactory("MockPoolAddressesProvider");
        const MockRewardsFactory = await ethers.getContractFactory("MockAaveRewardsController");

        // 1. Non-admin reverts across all admin setters & reward claimers
        const dummyReward = await f.deployMockToken("RWD", 18);
        await expect(aaveYieldAdapter.connect(trader1).setAaveV3Provider(addressesProvider.address)).to.be.reverted;
        await expect(aaveYieldAdapter.connect(trader1).setRewardsController(trader1.address)).to.be.reverted;
        await expect(aaveYieldAdapter.connect(trader1).setDefaultAaveV4Spoke(mockAaveV4Spoke.address)).to.be.reverted;
        await expect(aaveYieldAdapter.connect(trader1).setAaveV3Token(weth.address)).to.be.reverted;
        await expect(aaveYieldAdapter.connect(trader1).setAaveV4Market(usdt.address, mockAaveV4Spoke.address, usdtReserveId)).to.be.reverted;
        await expect(aaveYieldAdapter.connect(trader1).setAaveV4Token(usdt.address)).to.be.reverted;
        await expect(aaveYieldAdapter.connect(trader1).disableTokenRoute(weth.address)).to.be.reverted;
        await expect(aaveYieldAdapter.connect(trader1).claimAndSweepRewards(trader1.address)).to.be.reverted;
        await expect(
            aaveYieldAdapter.connect(trader1).claimReward([aWeth.address], dummyReward.address, 1, trader1.address)
        ).to.be.reverted;

        // 2. Views on unconfigured token (`Venue.NONE` -> 0)
        const uncfg = await f.deployMockToken("UNCFG", 18);
        expect(await aaveYieldAdapter.isTokenSupported(uncfg.address)).to.be.false;
        expect(await aaveYieldAdapter.callStatic.getTotalUnderlying(uncfg.address)).to.equal(0);
        expect(await aaveYieldAdapter.getAvailableLiquidity(uncfg.address)).to.equal(0);

        // 3. Idempotent `setAaveV3Token` (`changed == false`) & `disableTokenRoute` on unconfigured token (`prevVenue == Venue.NONE`)
        await expect(aaveYieldAdapter.setAaveV3Token(weth.address))
            .to.emit(aaveYieldAdapter, "TokenRouteUpdated")
            .withArgs(weth.address, 1, aWeth.address, 0);
        await expect(aaveYieldAdapter.disableTokenRoute(uncfg.address))
            .to.emit(aaveYieldAdapter, "TokenRouteUpdated")
            .withArgs(uncfg.address, 0, ethers.constants.AddressZero, 0);

        // 4. `claimAndSweepRewards` & `claimReward` validation, empty arrays, and 0-claimed branches
        await expect(aaveYieldAdapter.claimAndSweepRewards(ethers.constants.AddressZero))
            .to.be.revertedWithCustomError(aaveYieldAdapter, "ZeroAddress");
        await expect(aaveYieldAdapter.claimAndSweepRewards(treasurySafe.address))
            .to.be.revertedWithCustomError(aaveYieldAdapter, "ZeroAddress"); // rewardsController == 0

        await expect(aaveYieldAdapter.claimReward([aWeth.address], dummyReward.address, 1, ethers.constants.AddressZero))
            .to.be.revertedWithCustomError(aaveYieldAdapter, "ZeroAddress");
        await expect(aaveYieldAdapter.claimReward([aWeth.address], ethers.constants.AddressZero, 1, treasurySafe.address))
            .to.be.revertedWithCustomError(aaveYieldAdapter, "ZeroAddress");
        await expect(aaveYieldAdapter.claimReward([aWeth.address], dummyReward.address, 1, treasurySafe.address))
            .to.be.revertedWithCustomError(aaveYieldAdapter, "ZeroAddress"); // rewardsController == 0

        const mockRewards = await MockRewardsFactory.deploy();
        await aaveYieldAdapter.setRewardsController(mockRewards.address);

        // Empty `_assets` early return & 0-claimed amount (no event)
        await aaveYieldAdapter.claimReward([], dummyReward.address, 1, treasurySafe.address);
        await mockRewards.setRewardBalance(aaveYieldAdapter.address, dummyReward.address, 0);
        await expect(aaveYieldAdapter.claimAndSweepRewards(treasurySafe.address))
            .to.not.emit(aaveYieldAdapter, "RewardsClaimedAndSwept");
        await expect(
            aaveYieldAdapter.claimReward([aWeth.address], dummyReward.address, ethers.constants.MaxUint256, treasurySafe.address)
        ).to.not.emit(aaveYieldAdapter, "RewardsClaimedAndSwept");

        // `supportedATokens.length == 0` early return on a fresh adapter
        const emptyAdapter = (await upgrades.deployProxy(
            AaveYieldAdapterFactory,
            [portfolioArb.address, addressesProvider.address, ethers.constants.AddressZero],
            { kind: "transparent" }
        )) as AaveYieldAdapter;
        await emptyAdapter.setRewardsController(mockRewards.address);
        await expect(emptyAdapter.claimAndSweepRewards(treasurySafe.address))
            .to.not.emit(emptyAdapter, "RewardsClaimedAndSwept");

        // 5. `AaveV3Logic.resolveProvider` zero-pool revert & `validateAndGetAToken` `!ok` + `aTokenAddr == 0`
        const zeroPoolProvider = await MockProviderFactory.deploy(ethers.constants.AddressZero, ethers.constants.AddressZero);
        await expect(
            upgrades.deployProxy(
                AaveYieldAdapterFactory,
                [portfolioArb.address, zeroPoolProvider.address, ethers.constants.AddressZero],
                { kind: "transparent" }
            )
        ).to.be.revertedWithCustomError(aaveYieldAdapter, "ZeroAddress");

        // Uninitialized reserve (`aTokenAddr == address(0)`) -> InvalidMarketConfiguration
        await expect(aaveYieldAdapter.setAaveV3Token(uncfg.address))
            .to.be.revertedWithCustomError(aaveYieldAdapter, "InvalidMarketConfiguration");

        // Non-pool contract (`getReserveData` staticcall fails -> `!ok`) -> InvalidMarketConfiguration
        const badPoolProvider = await MockProviderFactory.deploy(dummyReward.address, ethers.constants.AddressZero);
        const badPoolAdapter = (await upgrades.deployProxy(
            AaveYieldAdapterFactory,
            [portfolioArb.address, badPoolProvider.address, ethers.constants.AddressZero],
            { kind: "transparent" }
        )) as AaveYieldAdapter;
        await expect(badPoolAdapter.setAaveV3Token(weth.address))
            .to.be.revertedWithCustomError(badPoolAdapter, "InvalidMarketConfiguration");

        // EOA target (`staticcall` returns ok=true with ret.length == 0 < 0x120) -> InvalidMarketConfiguration
        const eoaPoolProvider = await MockProviderFactory.deploy(trader1.address, ethers.constants.AddressZero);
        const eoaPoolAdapter = (await upgrades.deployProxy(
            AaveYieldAdapterFactory,
            [portfolioArb.address, eoaPoolProvider.address, ethers.constants.AddressZero],
            { kind: "transparent" }
        )) as AaveYieldAdapter;
        await expect(eoaPoolAdapter.setAaveV3Token(weth.address))
            .to.be.revertedWithCustomError(eoaPoolAdapter, "InvalidMarketConfiguration");

        // AaveV4Logic.validateReserve underlying mismatch (`res.underlying != _expectedUnderlying`)
        await expect(
            aaveYieldAdapter.setAaveV4Market(weth.address, mockAaveV4Spoke.address, usdtReserveId)
        ).to.be.revertedWithCustomError(aaveYieldAdapter, "InvalidMarketConfiguration");

        // 6. `_withdraw` `Venue.NONE` (`TokenNotSupported`) and `withdrawn == 0` early returns for both Aave V3 & Aave V4
        await ethers.provider.send("hardhat_impersonateAccount", [portfolioArb.address]);
        const pmSigner = await ethers.getSigner(portfolioArb.address);
        await f.setHardhatBalance(pmSigner, Utils.toWei("2"));

        const probeHex = ethers.utils.hexZeroPad(Utils.toWei("123456789").toHexString(), 32);
        let principalSlot = -1;
        for (let slot = 0; slot <= 320; slot++) {
            const candidate = ethers.utils.solidityKeccak256(["uint256", "uint256"], [uncfg.address, slot]);
            const orig = await ethers.provider.getStorageAt(aaveYieldAdapter.address, candidate);
            await ethers.provider.send("hardhat_setStorageAt", [aaveYieldAdapter.address, candidate, probeHex]);
            if ((await aaveYieldAdapter.principalStaked(uncfg.address)).eq(Utils.toWei("123456789"))) {
                principalSlot = slot;
                await ethers.provider.send("hardhat_setStorageAt", [aaveYieldAdapter.address, candidate, orig]);
                break;
            }
            await ethers.provider.send("hardhat_setStorageAt", [aaveYieldAdapter.address, candidate, orig]);
        }
        expect(principalSlot).to.be.gte(0);

        // (a) `Venue.NONE` on `_withdraw`
        const uncfgKey = ethers.utils.solidityKeccak256(["uint256", "uint256"], [uncfg.address, principalSlot]);
        await ethers.provider.send("hardhat_setStorageAt", [
            aaveYieldAdapter.address,
            uncfgKey,
            ethers.utils.hexZeroPad(Utils.toWei("1").toHexString(), 32),
        ]);
        await expect(aaveYieldAdapter.connect(pmSigner).onWithdraw(uncfg.address, Utils.toWei("1")))
            .to.be.revertedWithCustomError(aaveYieldAdapter, "TokenNotSupported");
        await ethers.provider.send("hardhat_setStorageAt", [aaveYieldAdapter.address, uncfgKey, ethers.constants.HashZero]);

        // (b) `withdrawn == 0` on Aave V3 (`available == 0` in `AaveV3Logic.withdraw`)
        const wethKey = ethers.utils.solidityKeccak256(["uint256", "uint256"], [weth.address, principalSlot]);
        await ethers.provider.send("hardhat_setStorageAt", [
            aaveYieldAdapter.address,
            wethKey,
            ethers.utils.hexZeroPad(Utils.toWei("1").toHexString(), 32),
        ]);
        await expect(aaveYieldAdapter.connect(pmSigner).onWithdraw(weth.address, Utils.toWei("1")))
            .to.not.emit(aaveYieldAdapter, "Withdrawn");
        expect(await aaveYieldAdapter.principalStaked(weth.address)).to.equal(0);

        // (c) `withdrawn == 0` on Aave V4 (`available == 0` in `AaveV4Logic.withdrawCap`)
        const usdtKey = ethers.utils.solidityKeccak256(["uint256", "uint256"], [usdt.address, principalSlot]);
        await ethers.provider.send("hardhat_setStorageAt", [
            aaveYieldAdapter.address,
            usdtKey,
            ethers.utils.hexZeroPad(Utils.parseUnits("1", token_decimals).toHexString(), 32),
        ]);
        await expect(aaveYieldAdapter.connect(pmSigner).onWithdraw(usdt.address, Utils.parseUnits("1", token_decimals)))
            .to.not.emit(aaveYieldAdapter, "Withdrawn");
        expect(await aaveYieldAdapter.principalStaked(usdt.address)).to.equal(0);

        await ethers.provider.send("hardhat_stopImpersonatingAccount", [portfolioArb.address]);
    });

    it("Should cover AaveV3Logic.withdraw and AaveV4Logic.withdrawCap clamp and bubbleRevert catch-else branches", async () => {
        markSyntheticDriftTest();

        // Stake 80 WETH on Aave V3 and 800 USDT on Aave V4
        await f.depositNative(portfolioArb, trader1, "100");
        await usdt.mint(trader1.address, Utils.parseUnits("1000", token_decimals));
        await f.depositToken(portfolioArb, trader1, usdt, token_decimals, USDT, "1000");
        await aaveYieldAdapter.rebalanceYield(WETH);
        await aaveYieldAdapter.rebalanceYield(USDT);

        // --- AaveV3Logic.withdraw catch-else (`UtilsLibrary.bubbleRevert`) & `_amount > available` clamp ---
        // 1) `_maxFallbackCap == 0` during `harvestYield` with `burnExtra = 5` -> bubbles revert
        await weth.connect(owner).deposit({ value: Utils.toWei("2") });
        await weth.connect(owner).approve(mockAavePool.address, Utils.toWei("2"));
        await mockAavePool.connect(owner).accrueYield(weth.address, aaveYieldAdapter.address, Utils.toWei("2"));
        await mockAavePool.setBurnExtraOnWithdraw(weth.address, Utils.toWei("3"));
        await expect(aaveYieldAdapter.harvestYield(WETH)).to.be.reverted;

        // 2) `available > _maxFallbackCap` (unharvested 2 WETH yield > 1 wei) on `withdrawPrincipalToPortfolio` -> bubbles revert
        await expect(aaveYieldAdapter.withdrawPrincipalToPortfolio(weth.address)).to.be.reverted;
        await mockAavePool.setBurnExtraOnWithdraw(weth.address, 0);

        // Harvest yield normally (leaves a 2-wei cushion, so `available == principalStaked + 2`)
        await aaveYieldAdapter.harvestYield(WETH);

        // 3) `getAvailableLiquidity < available` when `burnExtra == 1` -> skips max fallback and bubbles revert
        await mockAavePool.setBurnExtraOnWithdraw(weth.address, 1);
        const aWethCash = await weth.balanceOf(aWeth.address);
        const drainAmt = aWethCash.sub(Utils.toWei("1"));
        await ethers.provider.send("hardhat_impersonateAccount", [aWeth.address]);
        const aWethSigner = await ethers.getSigner(aWeth.address);
        await f.setHardhatBalance(aWethSigner, Utils.toWei("1"));
        await weth.connect(aWethSigner).transfer(owner.address, drainAmt);
        await f.setHardhatBalance(aWethSigner, BigNumber.from(0));
        await ethers.provider.send("hardhat_stopImpersonatingAccount", [aWeth.address]);

        await ethers.provider.send("hardhat_impersonateAccount", [portfolioArb.address]);
        const pmSigner = await ethers.getSigner(portfolioArb.address);
        await f.setHardhatBalance(pmSigner, Utils.toWei("2"));
        await expect(aaveYieldAdapter.connect(pmSigner).onWithdraw(weth.address, Utils.toWei("80"))).to.be.reverted;

        // Restore pool cash & test `_amount > available` clamp in `AaveV3Logic.withdraw` (burn 2 wei aWeth -> available < 80 WETH)
        await weth.connect(owner).transfer(aWeth.address, drainAmt);
        await mockAavePool.setBurnExtraOnWithdraw(weth.address, 0);
        await ethers.provider.send("hardhat_impersonateAccount", [aaveYieldAdapter.address]);
        const adSigner = await ethers.getSigner(aaveYieldAdapter.address);
        await f.setHardhatBalance(adSigner, Utils.toWei("1"));
        await aWeth.connect(adSigner).transfer(owner.address, 2);
        await f.setHardhatBalance(adSigner, BigNumber.from(0));
        await ethers.provider.send("hardhat_stopImpersonatingAccount", [aaveYieldAdapter.address]);

        await aaveYieldAdapter.connect(pmSigner).onWithdraw(weth.address, Utils.toWei("80"));
        expect(await aaveYieldAdapter.principalStaked(weth.address)).to.equal(0);
        await ethers.provider.send("hardhat_stopImpersonatingAccount", [portfolioArb.address]);

        // --- AaveV4Logic.withdrawCap catch-else (`UtilsLibrary.bubbleRevert`) ---
        const usdtYield = Utils.parseUnits("5", token_decimals);
        await usdt.mint(owner.address, usdtYield);
        await usdt.connect(owner).approve(mockAaveV4Spoke.address, usdtYield);
        await mockAaveV4Spoke.connect(owner).accrueYield(usdt.address, aaveYieldAdapter.address, usdtYield);

        await mockAaveV4Spoke.setRevertFiniteWithdraw(usdtReserveId, true);
        // 1) `_maxFallbackCap == 0` during `harvestYield` -> bubbles revert
        await expect(aaveYieldAdapter.harvestYield(USDT)).to.be.revertedWith(
            "MockAaveV4Spoke: share burn ceil rounding"
        );
        // 2) `available > _maxFallbackCap` (unharvested yield > 1) -> bubbles revert
        await expect(aaveYieldAdapter.withdrawPrincipalToPortfolio(usdt.address)).to.be.revertedWith(
            "MockAaveV4Spoke: share burn ceil rounding"
        );

        // Harvest yield normally (leaves a 2-unit cushion, so `available == principalStaked + 2`)
        await mockAaveV4Spoke.setRevertFiniteWithdraw(usdtReserveId, false);
        await aaveYieldAdapter.harvestYield(USDT);

        // 3) `getAvailableLiquidity < available` -> skips max fallback and bubbles revert
        await mockAaveV4Spoke.setRevertFiniteWithdraw(usdtReserveId, true);
        const usdtAssetId = await mockAaveV4Hub.tokenToAssetId(usdt.address);
        await mockAaveV4Hub.setLiquidityOverride(usdtAssetId, true, Utils.parseUnits("1", token_decimals));
        await expect(aaveYieldAdapter.withdrawPrincipalToPortfolio(usdt.address)).to.be.revertedWith(
            "MockAaveV4Spoke: share burn ceil rounding"
        );
        await mockAaveV4Hub.setLiquidityOverride(usdtAssetId, false, 0);
        await mockAaveV4Spoke.setRevertFiniteWithdraw(usdtReserveId, false);
        await aaveYieldAdapter.withdrawPrincipalToPortfolio(usdt.address);
        expect(await aaveYieldAdapter.principalStaked(usdt.address)).to.equal(0);
    });
});
