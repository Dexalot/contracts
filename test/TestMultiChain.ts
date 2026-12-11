/**
 * The test runner for Dexalot Portfolio Bridge Main & MultiChain Yield Adapters
 */

import Utils from "./utils";

import { SignerWithAddress } from "@nomiclabs/hardhat-ethers/signers";

import {
    AaveYieldAdapter,
    AvalancheYieldAdapter,
    InventoryManager,
    LzV2App,
    MainnetRFQ,
    MockAaveV3Pool,
    MockToken,
    MockWrappedToken,
    PortfolioBridgeMain,
    PortfolioBridgeSub,
    PortfolioMain,
    PortfolioSub,
} from "../typechain-types";
type LZEndpointMock = Contract;
import * as f from "./MakeTestSuite";

import { expect } from "chai";
import { ethers } from "hardhat";
import { BigNumber, Contract } from "ethers";

const DEBUG = process.env.TEST_DEBUG === "true" || process.env.DEBUG === "1";
// RUN : TEST_DEBUG=true npx hardhat test ./test/TestMultiChain.ts
const debugLog = (...args: any[]) => {
    if (DEBUG) console.log(...args);
};
const fmt = (v: BigNumber, dec = 18) => `${ethers.utils.formatUnits(v, dec)} (${v.toString()} raw)`;

describe("MultiChain Deployments & Interactions", () => {
    let portfolioAvax: PortfolioMain;
    let portfolioArb: PortfolioMain;
    let portfolioBase: PortfolioMain;
    let portfolioGun: PortfolioMain;
    let portfolioSub: PortfolioSub;
    let portfolioBridgeSub: PortfolioBridgeSub;
    let inventoryManager: InventoryManager;

    let avalancheYieldAdapter: AvalancheYieldAdapter;

    let aaveYieldAdapter: AaveYieldAdapter;
    let mockAavePool: MockAaveV3Pool;
    let weth: MockWrappedToken;
    let aWeth: MockToken;
    let aUsdt: MockToken;

    let lzEndpointMain: LZEndpointMock;
    let lzEndpointGun: LZEndpointMock;
    let lzEndpointArb: LZEndpointMock;
    let lzEndpointBase: LZEndpointMock;
    let lzEndpointSub: LZEndpointMock;

    let lzAppAvax: LzV2App;
    let lzAppArb: LzV2App;
    let lzAppBase: LzV2App;
    let lzAppGun: LzV2App;

    let portfolioBridgeMain: PortfolioBridgeMain;
    let portfolioBridgeArb: PortfolioBridgeMain;
    let portfolioBridgeBase: PortfolioBridgeMain;
    let portfolioBridgeGun: PortfolioBridgeMain;

    let mainnetRFQAvax: MainnetRFQ;
    let mainnetRFQGun: MainnetRFQ;
    let mainnetRFQArb: MainnetRFQ;
    let mainnetRFQBase: MainnetRFQ;

    let owner: SignerWithAddress;
    let admin: SignerWithAddress;
    let auctionAdmin: SignerWithAddress;
    let trader1: SignerWithAddress;
    let trader2: SignerWithAddress;
    let other1: SignerWithAddress;
    let printPortfolioDetails = true;

    const token_decimals = 6;
    let USDTArb: MockToken;
    let USDtAvax: MockToken;

    const portfolios: PortfolioMain[] = [];
    const portfolioBridges: PortfolioBridgeMain[] = [];
    const lzEndpoints: LZEndpointMock[] = [];
    const lzApps: LzV2App[] = [];
    const mainnetRFQs: MainnetRFQ[] = [];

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
            auctionAdmin: admin2,
            trader1: t1,
            trader2: t2,
            other1: o1,
        } = await f.getAccounts();
        owner = owner1;
        admin = admin1;
        auctionAdmin = admin2;
        trader1 = t1;
        trader2 = t2;
        other1 = o1;

        debugLog("Owner", owner.address);
        debugLog("Admin", admin.address);
        debugLog("AuctionAdmin", auctionAdmin.address);
        debugLog("Trader1", trader1.address);
        debugLog("Trader2", trader2.address);
    });

    beforeEach(async function () {
        const portfolioContracts = await f.deployCompleteMultiChainPortfolio(true);
        portfolioAvax = portfolioContracts.portfolioAvax.portfolioMain;
        portfolioArb = portfolioContracts.portfolioArb.portfolioMain;
        portfolioBase = portfolioContracts.portfolioBase.portfolioMain;
        portfolioGun = portfolioContracts.portfolioGun.portfolioMain;
        portfolioSub = portfolioContracts.portfolioSub;
        portfolioBridgeSub = portfolioContracts.portfolioBridgeSub;
        inventoryManager = portfolioContracts.inventoryManager;

        avalancheYieldAdapter = portfolioContracts.portfolioAvax.avalancheYieldAdapter;

        if (!portfolioContracts.portfolioArb.wrappedNative || !portfolioContracts.portfolioBase.wrappedNative
            || !portfolioContracts.portfolioArb.aaveYieldAdapter || !portfolioContracts.portfolioArb.mockAavePool) {
            throw new Error("Arbitrum/Base portfolio must have wrappedNative deployed");
        }
        aaveYieldAdapter = portfolioContracts.portfolioArb.aaveYieldAdapter;
        mockAavePool = portfolioContracts.portfolioArb.mockAavePool;

        weth = portfolioContracts.portfolioArb.wrappedNative;

        // Enable 80% Aave staking for WETH on Arbitrum (set gasSwapRatio to 0.01 WETH so minDeposit * 50 = 0.95 WETH) and cache aWETH
        await portfolioArb.setBridgeParam(Utils.fromUtf8("WETH"), 0, Utils.toWei("0.01"), false);
        await portfolioArb.setYieldStakeBps(Utils.fromUtf8("WETH"), 8000);
        const aWethAddr = (await mockAavePool.getReserveData(weth.address)).aTokenAddress;
        aWeth = await ethers.getContractAt("MockToken", aWethAddr);

        portfolioBridgeMain = portfolioContracts.portfolioBridgeAvax;
        portfolioBridgeArb = portfolioContracts.portfolioBridgeArb;
        portfolioBridgeBase = portfolioContracts.portfolioBridgeBase;
        portfolioBridgeGun = portfolioContracts.portfolioBridgeGun;

        lzEndpointMain = portfolioContracts.lzEndpointAvax as LZEndpointMock;
        lzEndpointGun = portfolioContracts.lzEndpointGun as LZEndpointMock;
        lzEndpointArb = portfolioContracts.lzEndpointArb as LZEndpointMock;
        lzEndpointBase = portfolioContracts.lzEndpointBase as LZEndpointMock;
        lzEndpointSub = portfolioContracts.lzEndpointSub as LZEndpointMock;

        lzAppAvax = portfolioContracts.lzAppAvax;
        lzAppArb = portfolioContracts.lzAppArb;
        lzAppBase = portfolioContracts.lzAppBase;
        lzAppGun = portfolioContracts.lzAppGun;

        mainnetRFQAvax = portfolioContracts.mainnetRFQAvax;
        mainnetRFQGun = portfolioContracts.mainnetRFQGun;
        mainnetRFQArb = portfolioContracts.mainnetRFQArb;
        mainnetRFQBase = portfolioContracts.mainnetRFQBase;

        // Clear the arrays
        portfolios.length = 0;
        portfolioBridges.length = 0;
        lzEndpoints.length = 0;
        lzApps.length = 0;
        mainnetRFQs.length = 0;

        // Arrays should have the environment objects in the same order
        portfolios.push(portfolioAvax, portfolioArb, portfolioBase, portfolioGun);
        portfolioBridges.push(portfolioBridgeMain, portfolioBridgeArb, portfolioBridgeBase, portfolioBridgeGun);
        lzEndpoints.push(lzEndpointMain, lzEndpointArb, lzEndpointBase, lzEndpointGun);
        lzApps.push(lzAppAvax, lzAppArb, lzAppBase, lzAppGun);
        mainnetRFQs.push(mainnetRFQAvax, mainnetRFQArb, mainnetRFQBase, mainnetRFQGun);

        // Deploy 2 USDT tokens to be traded as one ("USDT"): 1 on Avax and 1 on Arb
        USDTArb = await f.deployMockToken("USDT", token_decimals);
        USDtAvax = await f.deployMockToken("USDt", token_decimals);

        // Register ERC20 tokens on PortfolioMain/Sub and deploy their BENQI (qiUSDt) & Aave V3 (aArbUSDT) yield markets
        await f.addToken(portfolioAvax, portfolioSub, USDtAvax, 0.5, 0, true, 0, "USDT");
        await f.addAvalancheBenqiMarket(portfolioAvax, avalancheYieldAdapter, USDtAvax, "BENQI USDt", "qiUSDt", 8000);

        await f.addToken(portfolioArb, portfolioSub, USDTArb, 0.5, 0, true, 0, "USDT");
        const aUsdtAddr = await f.addAaveYieldV3Market(
            portfolioArb,
            aaveYieldAdapter,
            mockAavePool,
            USDTArb,
            "Aave Arbitrum USDT",
            "aArbUSDT",
            8000
        );
        aUsdt = await ethers.getContractAt("MockToken", aUsdtAddr);
        if (printPortfolioDetails) {
            if (DEBUG) {
                await f.printTokens(
                    [portfolioAvax, portfolioArb, portfolioGun, portfolioBase],
                    portfolioSub,
                    portfolioBridgeSub
                );
            }
            printPortfolioDetails = false;
        }
    });

    it("Should not initialize again after deployment", async function () {
        debugLog("\n=== [MC Test 1] Re-initialization Guards Across All Bridges ===");
        let counter = 0;
        for (const pb of portfolioBridges) {
            await expect(pb.initialize(0, lzApps[counter].address, owner.address))
                .to.be.revertedWith("Initializable: contract is already initialized");
            counter++;
        }
        debugLog("1.1 Re-initialization guards verified across", counter, "bridges");
    });

    it("Should get portfolio address correctly", async () => {
        debugLog("\n=== [MC Test 2] Distinct Portfolio Addresses ===");
        let counter = 0;
        let previousPrtfAddress = "0x";
        for (const pb of portfolioBridges) {
            const prtfAddress = await pb.getPortfolio();
            debugLog(`2.${counter + 1} bridge[${counter}] -> portfolio:`, prtfAddress);
            expect(prtfAddress).to.equal(portfolios[counter].address);
            expect(prtfAddress).not.to.equal(previousPrtfAddress);
            previousPrtfAddress = prtfAddress;
            counter++;
        }
    });

    it("Should portfolio natives be all different", async () => {
        debugLog("\n=== [MC Test 3] Distinct Native Symbols ===");
        let previousNative = "0x";
        let counter = 0;
        for (const p of portfolios) {
            const native = await p.native();
            debugLog(`3.${counter + 1} portfolio[${counter}] native:`, Utils.toUtf8(native));
            expect(native).not.to.equal(previousNative);
            previousNative = native;
            counter++;
        }
    });

    it("Should Default Destination be set to Dexalot Subnet for all mainnets", async () => {
        debugLog("\n=== [MC Test 4] Default Destination Chain ===");
        const { dexalotSubnet } = f.getChains();
        for (const pb of portfolioBridges) {
            expect(await pb.getDefaultDestinationChain()).to.be.equal(dexalotSubnet.chainListOrgId);
        }
        debugLog("4.1 Default destination chain verified across all bridges:", dexalotSubnet.chainListOrgId);
    });

    it("Should all MainnetRFQs & PortfolioBridgeMain have proper Roles setup on each other", async () => {
        debugLog("\n=== [MC Test 5] MainnetRFQ <-> PortfolioBridgeMain Roles ===");
        let counter = 0;
        for (const mrfq of mainnetRFQs) {
            const bridgeUser_role = await portfolioBridges[counter].BRIDGE_USER_ROLE();
            const porfoliobridge_role = await mrfq.PORTFOLIO_BRIDGE_ROLE();
            expect(await mrfq.hasRole(porfoliobridge_role, portfolioBridges[counter].address)).to.be.true;
            expect(await portfolioBridges[counter].hasRole(bridgeUser_role, mrfq.address)).to.be.true;
            counter++;
        }
        debugLog("5.1 MainnetRFQ <-> PortfolioBridgeMain roles verified across", counter, "chains");
    });

    it("Should all Portfolios & PortfolioBridgeMain have proper Roles setup on each other", async () => {
        debugLog("\n=== [MC Test 6] PortfolioMain <-> PortfolioBridgeMain Roles ===");
        let counter = 0;
        for (const p of portfolios) {
            const bridgeUser_role = await portfolioBridges[counter].BRIDGE_USER_ROLE();
            const porfoliobridge_role = await p.PORTFOLIO_BRIDGE_ROLE();
            expect(await portfolioBridges[counter].hasRole(bridgeUser_role, p.address)).to.be.true;
            expect(await p.hasRole(porfoliobridge_role, portfolioBridges[counter].address)).to.be.true;
            counter++;
        }
        debugLog("6.1 PortfolioMain <-> PortfolioBridgeMain roles verified across", counter, "chains");
    });

    it("Should set portfolio", async () => {
        debugLog("\n=== [MC Test 7] setPortfolio & Expected Token Counts ===");
        let counter = 0;
        const { chainsArray } = f.getChains();
        const expectedTokenCounts: Record<string, number> = {
            AVAX: 3, // AVAX, ALOT, USDt
            ETH: 2,  // WETH, USDT (ETH removed)
            ETHB: 1, // WETHB (ETHB removed)
            GUN: 1,  // GUN
        };
        for (const pb of portfolioBridges) {
            await pb.grantRole(await pb.DEFAULT_ADMIN_ROLE(), admin.address);
            await expect(pb.connect(trader1).setPortfolio(portfolios[counter].address)).to.be.revertedWith(/AccessControl:/);

            await pb.setPortfolio(portfolios[counter].address);
            expect(await pb.getPortfolio()).to.be.equal(portfolios[counter].address);
            const isRestricted = await portfolios[counter].nativeDepositsRestricted();
            const expectedSymbol = isRestricted
                ? await portfolios[counter].wrappedNative()
                : chainsArray[counter].nativeBytes32;
            const tokenDetails = await portfolios[counter].getTokenDetailsById(
                Utils.fromUtf8(Utils.toUtf8(expectedSymbol) + chainsArray[counter].chainListOrgId)
            );
            expect(tokenDetails.symbol).to.be.equal(expectedSymbol);

            const tokenList = await pb.getTokenList();
            debugLog(
                `7.${counter + 1} native=${chainsArray[counter].native} | restricted=${isRestricted} | tokens=[${tokenList.map((t: string) => Utils.toUtf8(t)).join(", ")}]`
            );
            expect(tokenList.length).to.equal(expectedTokenCounts[chainsArray[counter].native]);
            counter++;
        }
    });

    it("Should not revoke role if it is the only member or portfolio", async () => {
        debugLog("\n=== [MC Test 8] Last BRIDGE_USER_ROLE Revocation Guard ===");
        await expect(portfolioBridgeMain.revokeRole(await portfolioBridgeMain.BRIDGE_USER_ROLE(), mainnetRFQAvax.address))
            .to.emit(portfolioBridgeMain, "RoleUpdated");
        await expect(portfolioBridgeMain.revokeRole(await portfolioBridgeMain.BRIDGE_USER_ROLE(), owner.address))
            .to.be.revertedWithCustomError(portfolioBridgeMain, "CannotRemoveLastBridgeUser");
        await portfolioBridgeMain.grantRole(await portfolioBridgeMain.BRIDGE_USER_ROLE(), owner.address);
        await expect(portfolioBridgeMain.revokeRole(await portfolioBridgeMain.BRIDGE_USER_ROLE(), owner.address))
            .to.emit(portfolioBridgeMain, "RoleUpdated")
            .withArgs("PORTFOLIOBRIDGE", "REMOVE-ROLE", await portfolioBridgeMain.BRIDGE_USER_ROLE(), owner.address);
        debugLog("8.1 Last BRIDGE_USER_ROLE revocation guard verified");
    });

it("Should deposit native portfolioMain & withdraw from Subnet back to original host chain", async () => {
        debugLog("\n=== [MC Test 9] MultiChain Native Deposit & Withdraw ===");
        const { chainsArray } = f.getChains();

        let deposit_amount = 10; // ether
        let counter = 0;

        for (const p of portfolios) {
            const isRestricted = await p.nativeDepositsRestricted();
            const hostSymbol = isRestricted ? await p.wrappedNative() : chainsArray[counter].nativeBytes32;
            const subSymbol = chainsArray[counter].nativeBytes32;
            const depositWei = Utils.toWei(deposit_amount.toString());
            await f.depositNative(p, trader1, deposit_amount.toString());
            expect((await portfolioSub.getBalance(trader1.address, subSymbol)).total).to.equal(depositWei);

            // Keeper-Driven Vault Buffer: deposits remain 100% idle in PortfolioMain until rebalanceYield is called
            const adapterAddr = await p.yieldAdapter();
            const stakeBps = (await p.getTokenDetails(hostSymbol)).yieldStakeBps;
            let expectedIdle = depositWei;

            if (adapterAddr !== ethers.constants.AddressZero && stakeBps > 0) {
                const adapter = await ethers.getContractAt("BaseYieldAdapter", adapterAddr);
                const tokenAddr = (await p.getTokenDetails(hostSymbol)).tokenAddress;
                if (await adapter.isTokenSupported(tokenAddr)) {
                    await adapter.rebalanceYield(hostSymbol);
                    expectedIdle = depositWei.sub(depositWei.mul(stakeBps).div(10000));
                }
            }

            debugLog(
                `9.${counter + 1} [Deposit ${chainsArray[counter].native}] amt=${fmt(depositWei)} | restricted=${isRestricted} | stakeBps=${stakeBps} | expectedIdle=${fmt(expectedIdle)}`
            );

            if (isRestricted) {
                const wrappedToken = await ethers.getContractAt("IERC20Upgradeable", (await p.getTokenDetails(hostSymbol)).tokenAddress);
                expect(await wrappedToken.balanceOf(p.address)).to.equal(expectedIdle);
                expect(await ethers.provider.getBalance(p.address)).to.equal(0);
            } else {
                expect(await ethers.provider.getBalance(p.address)).to.equal(expectedIdle);
            }

            deposit_amount += 10;
            counter++;
        }

        deposit_amount = 10;
        counter = 0;
        for (const c of chainsArray) {
            if (c.native === "ALOT") {
                continue;
            }
            const p = portfolios[counter];
            const isRestricted = await p.nativeDepositsRestricted();
            const hostSymbol = isRestricted ? await p.wrappedNative() : c.nativeBytes32;
            const subSymbol = c.nativeBytes32;
            const symbolId = Utils.fromUtf8(Utils.toUtf8(hostSymbol) + c.chainListOrgId);
            const inv = await inventoryManager.get(subSymbol, symbolId);
            debugLog(`9.inv.${counter + 1} ${c.native} inventory:`, fmt(inv));
            expect(inv).to.be.equal(Utils.toWei(deposit_amount.toString()));
            deposit_amount += 10;
            counter++;
        }

        deposit_amount = 10;
        counter = 0;
        for (const p of portfolios) {
            const cDetails = chainsArray[counter];
            const isRestricted = await p.nativeDepositsRestricted();
            const hostSymbol = isRestricted ? await p.wrappedNative() : cDetails.nativeBytes32;
            const subSymbol = cDetails.nativeBytes32;
            const amount = (deposit_amount / 2).toString();
            const withdrawWei = Utils.toWei(amount);
            const remainingWei = Utils.toWei(amount);

            const tokenAddr = (await p.getTokenDetails(hostSymbol)).tokenAddress;
            const idleBeforeWithdraw = isRestricted
                ? await (await ethers.getContractAt("IERC20Upgradeable", tokenAddr)).balanceOf(p.address)
                : await ethers.provider.getBalance(p.address);

            await f.withdrawTokenToDst(portfolioSub, trader1, subSymbol, cDetails.evm_decimals, amount, cDetails.chainListOrgId);
            expect((await portfolioSub.getBalance(trader1.address, subSymbol)).total).to.equal(remainingWei);

            // Healthy market withdrawal pays from idle first and pulls any shortfall from yieldAdapter
            const expectedIdleAfterWithdraw = idleBeforeWithdraw.gt(withdrawWei)
                ? idleBeforeWithdraw.sub(withdrawWei)
                : BigNumber.from(0);

            debugLog(
                `9.w.${counter + 1} [Withdraw ${cDetails.native}] remaining=${fmt(remainingWei)} | expectedIdleAfterWithdraw=${fmt(expectedIdleAfterWithdraw)}`
            );

            if (isRestricted) {
                const wrappedToken = await ethers.getContractAt("IERC20Upgradeable", tokenAddr);
                expect(await wrappedToken.balanceOf(p.address)).to.equal(expectedIdleAfterWithdraw);
            } else {
                expect(await ethers.provider.getBalance(p.address)).to.equal(expectedIdleAfterWithdraw);
            }

            deposit_amount += 10;
            counter++;
        }

        deposit_amount = 10;
        counter = 0;
        for (const c of chainsArray) {
            if (c.native === "ALOT") {
                continue;
            }
            const p = portfolios[counter];
            const isRestricted = await p.nativeDepositsRestricted();
            const hostSymbol = isRestricted ? await p.wrappedNative() : c.nativeBytes32;
            const subSymbol = c.nativeBytes32;
            const symbolId = Utils.fromUtf8(Utils.toUtf8(hostSymbol) + c.chainListOrgId);
            expect(await inventoryManager.get(subSymbol, symbolId)).to.be.equal(Utils.toWei((deposit_amount / 2).toString()));
            deposit_amount += 10;
            counter++;
        }
    });

    it("Should add USDT from two different mainnets to be traded as one", async () => {
        debugLog("\n=== [MC Test 10] Multi-Chain Unified USDT Listing ===");
        expect(await portfolioAvax.getTokenList()).to.include(Utils.fromUtf8("USDt"));
        expect(await portfolioArb.getTokenList()).to.include(Utils.fromUtf8("USDT"));
        expect(await portfolioSub.getTokenList()).to.include(Utils.fromUtf8("USDT"));
        debugLog("10.1 USDt (Avax) & USDT (Arb) both mapped to unified USDT on Subnet");
    });

    it("Should deposit ERC20 portfolioMain & withdraw from Subnet back to original host chain", async () => {
        debugLog("\n=== [MC Test 11] MultiChain ERC20 (USDt/USDT) Deposit, Yield Staking & Withdraw ===");
        const { cChain, arbitrumChain } = f.getChains();

        const mint_amount = 200;

        await USDtAvax.mint(trader1.address, Utils.parseUnits(mint_amount.toString(), token_decimals));
        await USDTArb.mint(trader1.address, Utils.parseUnits(mint_amount.toString(), token_decimals));

        await USDtAvax.connect(trader1).approve(portfolioAvax.address, ethers.constants.MaxUint256);
        await USDTArb.connect(trader1).approve(portfolioArb.address, ethers.constants.MaxUint256);

        const deposit_amount = "100";
        const depositWei = Utils.parseUnits(deposit_amount, token_decimals);

        await f.depositToken(portfolioAvax, trader1, USDtAvax, token_decimals, Utils.fromUtf8("USDt"), deposit_amount);
        expect((await portfolioSub.getBalance(trader1.address, Utils.fromUtf8("USDT"))).total).to.equal(depositWei);

        await f.depositToken(portfolioArb, trader1, USDTArb, token_decimals, Utils.fromUtf8("USDT"), deposit_amount);
        let totalDeposits = 200;
        expect((await portfolioSub.getBalance(trader1.address, Utils.fromUtf8("USDT"))).total).to.equal(
            Utils.parseUnits(totalDeposits.toString(), token_decimals)
        );

        // Keeper-Driven Vault Buffer: deposits stay idle until rebalanceYield is called
        await avalancheYieldAdapter.rebalanceYield(Utils.fromUtf8("USDt"));
        await aaveYieldAdapter.rebalanceYield(Utils.fromUtf8("USDT"));

        debugLog(
            "11.1 After 100 USDt (Avax) + 100 USDT (Arb) deposits & keeper rebalance -> benqiStaked:",
            fmt(await avalancheYieldAdapter.principalStaked(USDtAvax.address), token_decimals),
            "| aaveStaked:",
            fmt(await aaveYieldAdapter.principalStaked(USDTArb.address), token_decimals)
        );
        expect(await avalancheYieldAdapter.principalStaked(USDtAvax.address)).to.equal(depositWei.mul(8000).div(10000));
        expect(await aaveYieldAdapter.principalStaked(USDTArb.address)).to.equal(depositWei.mul(8000).div(10000));

        const symbol = Utils.fromUtf8("USDT");
        let symbolId = Utils.fromUtf8("USDt" + cChain.chainListOrgId);
        expect(await inventoryManager.get(symbol, symbolId)).to.be.equal(depositWei);

        symbolId = Utils.fromUtf8("USDT" + arbitrumChain.chainListOrgId);
        expect(await inventoryManager.get(symbol, symbolId)).to.be.equal(depositWei);

        const withdraw_amount = (Number(deposit_amount) / 2).toString();
        const withdrawWei = Utils.parseUnits(withdraw_amount, token_decimals);
        const cChainfee = await portfolioSub.getBridgeFee(
            0,
            cChain.chainListOrgId,
            symbol,
            withdrawWei,
            trader1.address,
            Utils.emptyOptions()
        );

        await f.withdrawTokenToDst(portfolioSub, trader1, symbol, token_decimals, withdraw_amount, cChain.chainListOrgId);
        totalDeposits = totalDeposits - 50;

        // PortfolioSub bridges (withdrawWei - cChainfee) out of PortfolioMain; 20 idle is consumed first + shortfall pulled from adapter
        const remainingAvaxFunds = depositWei.sub(withdrawWei.sub(cChainfee));
        debugLog(
            "11.2 After 50 USDt Avax withdraw (fee:",
            fmt(cChainfee, token_decimals),
            ") -> benqiStaked:",
            fmt(await avalancheYieldAdapter.principalStaked(USDtAvax.address), token_decimals),
            "| pmIdle:",
            fmt(await USDtAvax.balanceOf(portfolioAvax.address), token_decimals)
        );
        expect((await portfolioSub.getBalance(trader1.address, symbol)).total).to.equal(
            Utils.parseUnits(totalDeposits.toString(), token_decimals)
        );
        expect(await USDtAvax.balanceOf(portfolioAvax.address)).to.equal(0);
        expect(await avalancheYieldAdapter.principalStaked(USDtAvax.address)).to.equal(remainingAvaxFunds);

        const arbFee = await portfolioSub.getBridgeFee(
            0,
            arbitrumChain.chainListOrgId,
            symbol,
            withdrawWei,
            trader1.address,
            Utils.emptyOptions()
        );

        await f.withdrawTokenToDst(portfolioSub, trader1, symbol, token_decimals, withdraw_amount, arbitrumChain.chainListOrgId);
        totalDeposits = totalDeposits - 50;

        const remainingArbFunds = depositWei.sub(withdrawWei.sub(arbFee));
        debugLog(
            "11.3 After 50 USDT Arb withdraw (fee:",
            fmt(arbFee, token_decimals),
            ") -> aaveStaked:",
            fmt(await aaveYieldAdapter.principalStaked(USDTArb.address), token_decimals),
            "| pmIdle:",
            fmt(await USDTArb.balanceOf(portfolioArb.address), token_decimals)
        );
        expect((await portfolioSub.getBalance(trader1.address, symbol)).total).to.equal(
            Utils.parseUnits(totalDeposits.toString(), token_decimals)
        );
        expect(await USDTArb.balanceOf(portfolioArb.address)).to.equal(0);
        expect(await aaveYieldAdapter.principalStaked(USDTArb.address)).to.equal(remainingArbFunds);

        symbolId = Utils.fromUtf8("USDt" + cChain.chainListOrgId);
        expect(await inventoryManager.get(symbol, symbolId)).to.be.equal(withdrawWei.add(cChainfee));

        symbolId = Utils.fromUtf8("USDT" + arbitrumChain.chainListOrgId);
        expect(await inventoryManager.get(symbol, symbolId)).to.be.equal(withdrawWei.add(arbFee));

        expect(await portfolioSub.tokenTotals(symbol)).to.be.equal(
            depositWei.add(cChainfee).add(arbFee)
        );
        await expect(
            f.withdrawTokenToDst(portfolioSub, trader1, symbol, token_decimals, deposit_amount, arbitrumChain.chainListOrgId)
        ).to.be.revertedWith("IM-INVT-02");
        debugLog("11.4 Cross-chain inventory cap (IM-INVT-02) verified");
    });
});
