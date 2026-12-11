/**
 * The test runner for Dexalot Portfolio Shared
 * Please do not test deposit/withdraw functions inside this test suite.
 */

import Utils from './utils';

import { SignerWithAddress } from "@nomiclabs/hardhat-ethers/signers";

import {
    ExchangeSub,
    OrderBooks,
    PortfolioMain, PortfolioSub,
    PortfolioBridgeMain,
    PortfolioBridgeMain__factory,
    LzV2App,
} from "../typechain-types";

import * as f from "./MakeTestSuite";

import { expect } from "chai";
import { ethers, upgrades } from "hardhat";
import { BigNumber } from "ethers";

const DEBUG = process.env.TEST_DEBUG === "true" || process.env.DEBUG === "1";
// RUN : TEST_DEBUG=true npx hardhat test ./test/TestPortfolioShared.ts

const debugLog = (...args: any[]) => {
    if (DEBUG) console.log(...args);
};
const fmt = (v: BigNumber, dec = 18) => `${ethers.utils.formatUnits(v, dec)} (${v.toString()} raw)`;

describe("Portfolio Shared", () => {
    let portfolio: PortfolioMain;
    let portfolioSub: PortfolioSub;
    let exchange: ExchangeSub;
    let orderBooks: OrderBooks;

    let owner: SignerWithAddress;
    let admin: SignerWithAddress;
    let auctionAdmin: SignerWithAddress;
    let trader1: SignerWithAddress;
    let trader2: SignerWithAddress;

    let lzAppMain: LzV2App;

    const AVAX: string = Utils.fromUtf8("AVAX");
    const ALOT: string = Utils.fromUtf8("ALOT");

    let bridgeFee: string;
    const auctionMode: any = 0;

    before(async () => {
        const { owner: owner1, admin: admin1, auctionAdmin: admin2, trader1: t1, trader2: t2 } = await f.getAccounts();
        owner = owner1;
        admin = admin1;
        auctionAdmin = admin2;
        trader1 = t1;
        trader2 = t2;

        debugLog("Owner", owner.address);
        debugLog("Admin", admin.address);
        debugLog("AuctionAdmin", auctionAdmin.address);
        debugLog("Trader1", trader1.address);
        debugLog("Trader2", trader2.address);
        const portfolioAvax = await f.deployCompleteAvaxPortfolio(true);
        if (DEBUG) {
            await f.printTokens([portfolioAvax.portfolioMain], portfolioAvax.portfolioSub, portfolioAvax.portfolioBridgeSub);
        }
    });

    beforeEach(async function () {
        const portfolioContracts = await f.deployCompleteAvaxPortfolio(true);
        portfolio = portfolioContracts.portfolioMain;
        portfolioSub = portfolioContracts.portfolioSub;
        lzAppMain = portfolioContracts.lzAppMainnet;
        bridgeFee = ethers.utils.parseEther("0.01").toString();
    });

    it("Should add and remove admin correctly", async function () {
        debugLog("\n=== [Shared Test 1] Admin Role Management ===");
        const role = await portfolio.DEFAULT_ADMIN_ROLE();
        await expect(portfolio.connect(trader1).grantRole(role, trader1.address)).to.be.revertedWith(/AccessControl:/);
        await portfolio.grantRole(role, trader1.address);
        expect(await portfolio.hasRole(role, trader1.address)).to.be.true;
        await expect(portfolio.connect(trader2).revokeRole(role, trader1.address)).to.be.revertedWith(/AccessControl:/);

        await expect(portfolio.revokeRole(role, ethers.constants.AddressZero))
            .to.be.revertedWithCustomError(portfolio, "ZeroAddress");
        await portfolio.revokeRole(role, trader1.address);
        expect(await portfolio.hasRole(role, trader1.address)).to.be.false;

        await expect(portfolio.revokeRole(role, owner.address))
            .to.be.revertedWithCustomError(portfolio, "CannotRemoveLastAdmin");
        await expect(portfolio.revokeRole(await portfolio.PORTFOLIO_BRIDGE_ROLE(), owner.address))
            .to.be.revertedWithCustomError(portfolio, "UseSetPortfolioBridge");

        const NO_ROLE = ethers.utils.keccak256(ethers.utils.toUtf8Bytes("NO_ROLE"));
        await expect(portfolio.revokeRole(NO_ROLE, owner.address))
            .to.emit(portfolio, "RoleUpdated")
            .withArgs("PORTFOLIO", "REMOVE-ROLE", NO_ROLE, owner.address);
        debugLog("1.1 Admin grant/revoke & last-admin guards verified");
    });

    it("Should have gas Swap Amount 1 and bridgeFee 0 for ALOT both in PMain and PSub", async () => {
        debugLog("\n=== [Shared Test 2] ALOT Default bridgeParams ===");
        let params = await portfolio.bridgeParams(ALOT);
        debugLog("2.1 PMain ALOT -> gasSwapRatio:", fmt(params.gasSwapRatio), "| fee:", fmt(params.fee), "| usedForGasSwap:", params.usedForGasSwap);
        expect(params.gasSwapRatio).to.equal(Utils.toWei("1"));
        expect(params.fee).to.equal(0);
        expect(params.usedForGasSwap).to.equal(true);

        let params2 = await portfolioSub.bridgeParams(ALOT);
        debugLog("2.2 PSub ALOT  -> gasSwapRatio:", fmt(params2.gasSwapRatio), "| fee:", fmt(params2.fee), "| usedForGasSwap:", params2.usedForGasSwap);
        expect(params2.gasSwapRatio).to.equal(Utils.toWei("1"));
        expect(params2.fee).to.equal(0);
        expect(params2.usedForGasSwap).to.equal(true);

        await portfolio.setBridgeParam(ALOT, Utils.toWei("0.2"), Utils.toWei("0.1"), true);
        params = await portfolio.bridgeParams(ALOT);
        debugLog("2.3 PMain ALOT after setBridgeParam(0.2, 0.1) -> gasSwapRatio locked:", fmt(params.gasSwapRatio), "| fee:", fmt(params.fee));
        expect(params.gasSwapRatio).to.equal(Utils.toWei("1"));
        expect(params.fee).to.equal(Utils.toWei("0.2"));
        expect(params.usedForGasSwap).to.equal(true);

        await portfolioSub.setBridgeParam(ALOT, Utils.toWei("0.2"), Utils.toWei("0.1"), true);
        params2 = await portfolioSub.bridgeParams(ALOT);
        expect(params2.gasSwapRatio).to.equal(Utils.toWei("1"));
        expect(params2.fee).to.equal(Utils.toWei("0.2"));
        expect(params2.usedForGasSwap).to.equal(true);

        const minAmounts = await portfolio.getMinDepositAmounts();
        expect(minAmounts[0]).includes(ALOT);
        expect(minAmounts[0]).includes(AVAX);
    });

    it("Should have gas Swap Amount 0.01 and bridgeFee 0 for AVAX both in PMain and PSub", async () => {
        debugLog("\n=== [Shared Test 3] AVAX Default bridgeParams ===");
        let params = await portfolio.bridgeParams(AVAX);
        debugLog("3.1 PMain AVAX -> gasSwapRatio:", fmt(params.gasSwapRatio), "| fee:", fmt(params.fee));
        expect(params.gasSwapRatio).to.equal(Utils.toWei("0.01"));
        expect(params.fee).to.equal(0);
        expect(params.usedForGasSwap).to.equal(false);

        let params2 = await portfolioSub.bridgeParams(AVAX);
        expect(params2.gasSwapRatio).to.equal(Utils.toWei("0"));
        expect(params2.fee).to.equal(0);
        expect(params2.usedForGasSwap).to.equal(false);

        await expect(portfolio.setBridgeParam(AVAX, Utils.toWei("0.3"), Utils.toWei("0"), true))
            .to.be.revertedWithCustomError(portfolio, "InvalidGasSwapRatio");
        await portfolio.setBridgeParam(AVAX, Utils.toWei("0.3"), Utils.toWei("0.1"), true);
        params = await portfolio.bridgeParams(AVAX);
        debugLog("3.2 PMain AVAX updated -> gasSwapRatio:", fmt(params.gasSwapRatio), "| fee:", fmt(params.fee));
        expect(params.gasSwapRatio).to.equal(Utils.toWei("0.1"));
        expect(params.fee).to.equal(Utils.toWei("0.3"));
        expect(params.usedForGasSwap).to.equal(false);

        await expect(portfolioSub.setBridgeParam(AVAX, Utils.toWei("0.3"), Utils.toWei("0"), true))
            .to.be.revertedWithCustomError(portfolioSub, "InvalidGasSwapRatio");
        await portfolioSub.setBridgeParam(AVAX, Utils.toWei("0.2"), Utils.toWei("0.1"), true);
        params2 = await portfolioSub.bridgeParams(AVAX);
        expect(params2.gasSwapRatio).to.equal(Utils.toWei("0.1"));
        expect(params2.fee).to.equal(Utils.toWei("0.2"));
        expect(params2.usedForGasSwap).to.equal(true);

        const minAmounts = await portfolio.getMinDepositAmounts();
        expect(minAmounts[0]).includes(ALOT);
        expect(minAmounts[0]).includes(AVAX);
        expect(minAmounts[0]).not.includes(Utils.fromUtf8("USDT"));
    });

    it("Should be able to set gasSwap Ratio to 0 in PortfolioSub for an auctionToken but not In PortfolioMain", async () => {
        debugLog("\n=== [Shared Test 4] Auction Token gasSwapRatio ===");
        const token_symbol = "USDT";
        const token_decimals = 6;
        const usdt = await f.deployMockToken(token_symbol, token_decimals);
        const USDT = Utils.fromUtf8(await usdt.symbol());

        await expect(f.addToken(portfolio, portfolioSub, usdt, 0, 0))
            .to.be.revertedWithCustomError(portfolio, "InvalidGasSwapRatio");
        expect((await portfolio.getTokenDetails(USDT)).auctionMode).to.be.equal(0);

        await f.addToken(portfolio, portfolioSub, usdt, 0.1, 2);
        expect((await portfolio.getTokenDetails(USDT)).auctionMode).to.be.equal(0);
        const params = await portfolio.bridgeParams(USDT);
        expect(params.gasSwapRatio).to.equal(Utils.parseUnits('0.1', token_decimals));
        expect(params.fee).to.equal(0);

        expect((await portfolioSub.getTokenDetails(USDT)).auctionMode).to.be.equal(2);
        let params2 = await portfolioSub.bridgeParams(USDT);
        expect(params2.gasSwapRatio).to.equal(0);
        expect(params2.fee).to.equal(0);

        await portfolioSub.setBridgeParam(USDT, Utils.parseUnits('0.3', token_decimals), Utils.parseUnits('0.1', token_decimals), true);
        params2 = await portfolioSub.bridgeParams(USDT);
        debugLog("4.1 PSub USDT updated -> gasSwapRatio:", fmt(params2.gasSwapRatio, 6), "| fee:", fmt(params2.fee, 6));
        expect(params2.gasSwapRatio).to.equal(Utils.parseUnits('0.1', token_decimals));
        expect(params2.fee).to.equal(Utils.parseUnits('0.3', token_decimals));
    });

    it("Should add, check and remove an PORTFOLIO_BRIDGE_ROLE correctly", async function () {
        debugLog("\n=== [Shared Test 5] PORTFOLIO_BRIDGE_ROLE Management ===");
        orderBooks = await f.deployOrderBooks();
        exchange = await f.deployExchangeSub(portfolioSub, orderBooks);
        const tradePairs = await f.deployTradePairs(orderBooks, portfolioSub, exchange);

        const role = await portfolio.PORTFOLIO_BRIDGE_ROLE();
        await expect(portfolio.connect(trader1).grantRole(role, tradePairs.address)).to.be.revertedWith(/AccessControl:/);
        await portfolio.grantRole(role, tradePairs.address);
        expect(await portfolio.hasRole(role, tradePairs.address)).to.be.true;
        await expect(portfolio.connect(trader1).revokeRole(role, tradePairs.address)).to.be.revertedWith(/AccessControl:/);
        await portfolio.grantRole(role, trader1.address);
        expect(await portfolio.hasRole(role, trader1.address)).to.be.true;
        await portfolio.revokeRole(role, trader1.address);
        expect(await portfolio.hasRole(role, trader1.address)).to.be.false;
        debugLog("5.1 PORTFOLIO_BRIDGE_ROLE grant/revoke verified");
    });

    it("Should set portfolio bridge correctly", async function () {
        debugLog("\n=== [Shared Test 6] setPortfolioBridge ===");
        const { cChain } = f.getChains();
        expect(await portfolio.getChainId()).to.be.equal(cChain.chainListOrgId);
        const PortfolioBridge = await ethers.getContractFactory("PortfolioBridgeMain") as PortfolioBridgeMain__factory;
        const portfolioBridge = await upgrades.deployProxy(
            PortfolioBridge, [0, lzAppMain.address, owner.address]) as PortfolioBridgeMain;
        await portfolioBridge.deployed();

        await portfolioBridge.setPortfolio(portfolio.address);
        await expect(portfolio.connect(trader1).setPortfolioBridge(portfolioBridge.address)).to.be.revertedWith(/AccessControl:/);

        await expect(portfolio.setPortfolioBridge(portfolioBridge.address))
            .to.emit(portfolio, "RoleRevoked")
            .to.emit(portfolio, "RoleGranted")
            .to.emit(portfolio, "AddressSet");
        debugLog("6.1 setPortfolioBridge updated to:", portfolioBridge.address);
    });

    it("Should set and get bridgeFee", async () => {
        debugLog("\n=== [Shared Test 7] setBridgeParam Fee & Validation ===");
        await expect(portfolio.connect(trader1).setBridgeParam(AVAX, bridgeFee, 0, true))
            .to.be.revertedWithCustomError(portfolio, "OnlyAdmin");
        await expect(portfolio.setBridgeParam(AVAX, Utils.toWei("0.1"), 0, true))
            .to.be.revertedWithCustomError(portfolio, "InvalidGasSwapRatio");

        await portfolio.setBridgeParam(AVAX, Utils.toWei("0.1"), Utils.toWei("0.1"), true);
        const fee = (await portfolio.bridgeParams(AVAX)).fee;
        debugLog("7.1 AVAX bridgeFee set to:", fmt(fee));
        expect(fee).to.be.equal(Utils.toWei("0.1"));
    });

    it("Should set bridgeParam gas swap amount for Portfolio from the admin account", async function () {
        debugLog("\n=== [Shared Test 8] Admin setBridgeParam gasSwapRatio ===");
        const { trader1, admin } = await f.getAccounts();
        const USDT = Utils.fromUtf8("USDT");

        await expect(portfolio.connect(trader1).setBridgeParam(USDT, 0, Utils.toWei("0.1"), true))
            .to.be.revertedWithCustomError(portfolio, "OnlyAdmin");
        await expect(portfolioSub.connect(admin).setBridgeParam(USDT, 0, Utils.toWei("0.1"), true))
            .to.be.revertedWithCustomError(portfolioSub, "OnlyAdmin");

        await portfolio.grantRole(await portfolio.DEFAULT_ADMIN_ROLE(), admin.address);
        await expect(portfolio.connect(admin).setBridgeParam(USDT, 0, Utils.toWei("0.1"), true))
            .to.emit(portfolio, "ParameterUpdated")
            .withArgs(USDT, "P-SET-BRIDGEPARAM", 0, Utils.toWei("0.1"));
        expect((await portfolio.bridgeParams(USDT)).gasSwapRatio).to.be.equal(Utils.toWei("0.1"));

        await portfolioSub.grantRole(await portfolioSub.DEFAULT_ADMIN_ROLE(), admin.address);
        await expect(portfolioSub.connect(admin).setBridgeParam(USDT, 0, Utils.toWei("0.1"), true))
            .to.emit(portfolioSub, "ParameterUpdated")
            .withArgs(USDT, "P-SET-BRIDGEPARAM", 0, Utils.toWei("0.1"));
        expect((await portfolioSub.bridgeParams(USDT)).gasSwapRatio).to.be.equal(Utils.toWei("0.1"));
        debugLog("8.1 Admin setBridgeParam verified on Main & Sub");
    });

    it("Should pause and unpause Portfolio from the admin account", async function () {
        debugLog("\n=== [Shared Test 9] Pause & Unpause Portfolio ===");
        await expect(portfolio.connect(trader1).pause()).to.be.revertedWith(/AccessControl:/);
        await expect(portfolio.connect(admin).pause()).to.be.revertedWith(/AccessControl:/);

        await portfolio.grantRole(await portfolio.DEFAULT_ADMIN_ROLE(), admin.address);
        await portfolio.connect(admin).pause();
        expect(await portfolio.paused()).to.be.true;

        await expect(portfolio.connect(trader1).unpause()).to.be.revertedWith(/AccessControl:/);
        await portfolio.connect(admin).unpause();
        expect(await portfolio.paused()).to.be.false;
        debugLog("9.1 Admin pause & unpause verified");
    });

    it("Should pause and unpause Portfolio deposit from the admin account", async function () {
        debugLog("\n=== [Shared Test 10] pauseDeposit Guards & Native Deposit ===");
        const token_symbol = "USDT";
        const token_decimals = 6;
        const usdt = await f.deployMockToken(token_symbol, token_decimals);
        const USDT = Utils.fromUtf8(await usdt.symbol());
        await f.addToken(portfolio, portfolioSub, usdt, 0.5, auctionMode);

        await usdt.mint(owner.address, Utils.parseUnits('1000', token_decimals));
        await expect(portfolio.connect(trader1).pauseDeposit(true)).to.be.revertedWith(/AccessControl:/);
        await expect(portfolio.connect(admin).pauseDeposit(true)).to.be.revertedWith(/AccessControl:/);

        await portfolio.grantRole(await portfolio.DEFAULT_ADMIN_ROLE(), admin.address);
        await portfolio.connect(admin).pauseDeposit(true);
        await expect(owner.sendTransaction({ to: portfolio.address, value: Utils.parseUnits('10', 18), gasLimit: 1000000 }))
            .to.be.revertedWithCustomError(portfolio, "DepositsPaused");

        const defaultBridgeProvider = await portfolio.getDefaultBridgeProvider();
        await expect(f.depositToken(portfolio, owner, usdt, token_decimals, USDT, '10'))
            .to.be.revertedWithCustomError(portfolio, "DepositsPaused");

        await portfolio.grantRole(await portfolio.ON_BEHALF_ROLE(), trader1.address);
        await usdt.mint(trader1.address, Utils.parseUnits('10', token_decimals));
        await usdt.connect(trader1).approve(portfolio.address, Utils.parseUnits('20', token_decimals));
        await expect(portfolio.connect(trader1).depositToken(owner.address, USDT, Utils.parseUnits('10', token_decimals), defaultBridgeProvider))
            .to.be.revertedWithCustomError(portfolio, "DepositsPaused");

        await portfolio.connect(admin).pauseDeposit(false);
        await expect(portfolio.depositToken(owner.address, USDT, 0, 0))
            .to.be.revertedWithCustomError(portfolio, "DepositBelowMinimum");
        await expect(portfolio.depositToken(owner.address, Utils.fromUtf8("NONE"), Utils.parseUnits('10', token_decimals), 0))
            .to.be.revertedWithCustomError(portfolio, "TokenNotSupported");
        await expect(portfolio.depositToken(owner.address, USDT, Utils.toWei('1001'), 0))
            .to.be.revertedWithCustomError(portfolio, "InsufficientBalance");
        await expect(portfolio.depositToken(owner.address, USDT, 0, defaultBridgeProvider))
            .to.be.revertedWithCustomError(portfolio, "DepositBelowMinimum");
        await expect(portfolio.depositToken(owner.address, Utils.fromUtf8("NONE"), Utils.parseUnits('10', token_decimals), defaultBridgeProvider))
            .to.be.revertedWithCustomError(portfolio, "TokenNotSupported");
        await expect(portfolio.depositToken(owner.address, USDT, Utils.parseUnits('1001', token_decimals), defaultBridgeProvider))
            .to.be.revertedWithCustomError(portfolio, "InsufficientBalance");

        await f.depositNative(portfolio, owner, '1000');
        const bal = await portfolioSub.getBalance(owner.address, AVAX);
        debugLog("10.1 Deposited 1000 AVAX -> subnet total:", fmt(bal.total));
        expect(bal.total).to.be.equal(Utils.toWei('1000'));
        expect(bal.available).to.be.equal(Utils.toWei('1000'));
    });

    it("Should return native tokens", async () => {
        debugLog("\n=== [Shared Test 11] getNative ===");
        const mainNative = await portfolio.getNative();
        const subNative = await portfolioSub.getNative();
        debugLog("11.1 Main native:", Utils.toUtf8(mainNative), "| Sub native:", Utils.toUtf8(subNative));
        expect(mainNative).to.equal(AVAX);
        expect(subNative).to.equal(ALOT);
    });

    it("Should revert with non-existing function call", async () => {
        debugLog("\n=== [Shared Test 12] Fallback UnknownFunction ===");
        const bogusAbi = "[{\"inputs\":[{\"internalType\":\"address\",\"name\":\"_contract\",\"type\":\"address\"}," +
            "{\"internalType\":\"string\",\"name\":\"_organization\",\"type\":\"string\"}]," +
            "\"name\":\"addMyContract\",\"outputs\":[],\"stateMutability\":\"nonpayable\",\"type\":\"function\"}]";
        const contract = new ethers.Contract(portfolio.address, bogusAbi, owner);
        await expect(contract.addMyContract(trader2.address, "SCAMMER"))
            .to.be.revertedWithCustomError(portfolio, "UnknownFunction");
        debugLog("12.1 Unknown function call reverted with UnknownFunction");
    });
});
