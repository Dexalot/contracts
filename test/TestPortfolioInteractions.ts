/**
 * The test runner for Dexalot Portfolio Interactions
 * Please DO test deposit/withdraw functions inside this test suite.
 */

import Utils from './utils';

import {
    PortfolioBridgeMain,
    PortfolioMain,
    PortfolioSub,
    MockToken,
    GasStation,
    TokenVestingCloneable,
    BannedAccounts__factory,
    TokenVestingCloneFactory,
    TokenVestingCloneable__factory,
    PortfolioBridgeSub,
} from '../typechain-types';

import * as f from "./MakeTestSuite";

import { expect } from "chai";
import { ethers } from "hardhat";
import { SignerWithAddress } from '@nomiclabs/hardhat-ethers/signers';
import { BigNumber, Contract } from 'ethers';

const DEBUG = process.env.TEST_DEBUG === "true" || process.env.DEBUG === "1";
// RUN : TEST_DEBUG=true npx hardhat test ./test/TestPortfolioInteractions.ts
const debugLog = (...args: any[]) => {
    if (DEBUG) console.log(...args);
};
const fmt = (v: BigNumber, dec = 18) => `${ethers.utils.formatUnits(v, dec)} (${v.toString()} raw)`;

describe("Portfolio Interactions", () => {
    let portfolioSub: PortfolioSub;
    let portfolioMain: PortfolioMain;
    let portfolioBridgeMain: PortfolioBridgeMain;
    let portfolioBridgeSub: PortfolioBridgeSub;
    let lzEndpointMain: Contract;
    let lzEndpointSub: Contract;

    let TokenVestingCloneable: TokenVestingCloneable__factory;
    let gasStation: GasStation;

    let token_symbol: string;
    let token_decimals: number;
    let usdt: MockToken;
    let USDT: string;

    let alot_token_symbol: string;
    let alot_token_decimals: number;
    let alot: MockToken;
    let ALOT: string;

    let mint_amount: string;
    let defaultDestinationChainId: number;

    let deposit_amount: string;
    let deposit_amount_less_fee: string;

    let owner: SignerWithAddress;
    let admin: SignerWithAddress;
    let auctionAdmin: SignerWithAddress;
    let trader1: SignerWithAddress;
    let trader2: SignerWithAddress;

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

        TokenVestingCloneable = await ethers.getContractFactory("TokenVestingCloneable") as TokenVestingCloneable__factory;
    });

    beforeEach(async function () {
        const portfolioContracts = await f.deployCompleteAvaxPortfolio(true);
        portfolioMain = portfolioContracts.portfolioMain;
        portfolioSub = portfolioContracts.portfolioSub;
        portfolioBridgeMain = portfolioContracts.portfolioBridgeMainnet;
        portfolioBridgeSub = portfolioContracts.portfolioBridgeSub;
        lzEndpointMain = portfolioContracts.lzEndpointMainnet;
        lzEndpointSub = portfolioContracts.lzEndpointSub;
        gasStation = portfolioContracts.gasStation;
        alot = portfolioContracts.alot;

        defaultDestinationChainId = await portfolioBridgeSub.getDefaultDestinationChain();

        token_symbol = "USDT";
        token_decimals = 18;
        usdt = await f.deployMockToken(token_symbol, token_decimals);
        USDT = Utils.fromUtf8(token_symbol);

        alot_token_symbol = "ALOT";
        alot_token_decimals = 18;
        ALOT = Utils.fromUtf8(alot_token_symbol);

        mint_amount = '1000';
        deposit_amount = '200'; // ether
        deposit_amount_less_fee = (parseFloat(deposit_amount)).toString();
    });

    it("Should include BRIDGE_USER_ROLE in PortfolioBridge by default", async function () {
        debugLog("\n=== [Interactions Test 1] Default PORTFOLIO_BRIDGE_ROLE ===");
        const role = await portfolioMain.PORTFOLIO_BRIDGE_ROLE();

        expect(await portfolioMain.hasRole(role, portfolioBridgeMain.address)).to.be.true;
        expect(await portfolioSub.hasRole(role, portfolioBridgeSub.address)).to.be.true;
        debugLog("1.1 PORTFOLIO_BRIDGE_ROLE granted on Main & Sub bridges");

        await expect(portfolioMain.revokeRole(role, portfolioMain.address))
            .to.be.revertedWithCustomError(portfolioMain, "UseSetPortfolioBridge");
        await expect(portfolioSub.revokeRole(role, portfolioSub.address))
            .to.be.revertedWithCustomError(portfolioSub, "UseSetPortfolioBridge");
        debugLog("1.2 Direct revokeRole reverted with UseSetPortfolioBridge");
    });

    // AVAX
    it("Should deposit native tokens to portfolio", async () => {
        debugLog("\n=== [Interactions Test 2] Native AVAX Deposit ===");
        await expect(f.depositNative(portfolioMain, owner, deposit_amount.toString())).to.emit(portfolioMain, "PortfolioUpdated");
        const res = await portfolioSub.getBalance(owner.address, Utils.fromUtf8("AVAX"));
        debugLog("2.1 Deposited", deposit_amount, "AVAX -> subnet total:", fmt(res.total), "| available:", fmt(res.available));
        expect(res.total).to.equal(Utils.toWei(deposit_amount_less_fee));
        expect(res.available).to.equal(Utils.toWei(deposit_amount_less_fee));
    });

    // ALOT, SLIME, ...
    it("Should deposit ERC20 token to portfolio using depositToken()", async () => {
        debugLog("\n=== [Interactions Test 3] ERC20 depositToken() Guards & Success ===");
        await f.addToken(portfolioMain, portfolioSub, usdt, 0.5);
        await usdt.mint(owner.address, Utils.toWei(mint_amount));
        await usdt.approve(portfolioMain.address, Utils.toWei(deposit_amount));

        await portfolioMain.connect(owner).pause();
        await expect(portfolioMain.depositToken(trader2.address, USDT, Utils.toWei(deposit_amount), 0)).to.be.revertedWith("Pausable: paused");
        await portfolioMain.connect(owner).unpause();

        await expect(portfolioMain.depositToken(trader2.address, USDT, Utils.toWei(deposit_amount), 0))
            .to.be.revertedWithCustomError(portfolioMain, "UnauthorizedSender");

        const bannedAccountsAddr = await portfolioMain.getBannedAccounts();
        const BannedAccounts = await ethers.getContractFactory("BannedAccounts") as BannedAccounts__factory;
        const bannedAccounts = BannedAccounts.attach(bannedAccountsAddr);
        await bannedAccounts.grantRole(await bannedAccounts.BAN_ADMIN_ROLE(), owner.address);
        await bannedAccounts.banAccount(owner.address, 1);
        await expect(portfolioMain.depositToken(owner.address, USDT, Utils.toWei(deposit_amount), 0))
            .to.be.revertedWithCustomError(portfolioMain, "AccountBanned");
        await bannedAccounts.unbanAccount(owner.address);

        await portfolioMain.depositToken(owner.address, USDT, Utils.toWei(deposit_amount), 0);
        const res = await portfolioSub.getBalance(owner.address, USDT);
        debugLog("3.1 Deposited", deposit_amount, "USDT -> subnet total:", fmt(res.total), "| available:", fmt(res.available));
        expect(res.total).to.equal(Utils.toWei(deposit_amount_less_fee));
        expect(res.available).to.equal(Utils.toWei(deposit_amount_less_fee));
    });

    it("Should deposit ERC20 token on behalf of an address if it is in the trusted contracts", async () => {
        debugLog("\n=== [Interactions Test 4] ON_BEHALF_ROLE depositToken Validation ===");
        const defaultBridgeProvider = await portfolioMain.getDefaultBridgeProvider();

        await f.addToken(portfolioMain, portfolioSub, usdt, 0.5);
        await usdt.mint(owner.address, Utils.toWei(mint_amount));
        await usdt.approve(portfolioMain.address, Utils.toWei(deposit_amount));

        await expect(portfolioMain.depositToken(trader2.address, USDT, Utils.toWei(deposit_amount), defaultBridgeProvider))
            .to.be.revertedWithCustomError(portfolioMain, "UnauthorizedSender");

        await portfolioMain.grantRole(await portfolioMain.ON_BEHALF_ROLE(), owner.address);
        await expect(portfolioMain.depositToken(trader2.address, USDT, 0, defaultBridgeProvider))
            .to.be.revertedWithCustomError(portfolioMain, "DepositBelowMinimum");
        await expect(portfolioMain.depositToken(trader2.address, Utils.fromUtf8("NONE"), Utils.toWei(deposit_amount), defaultBridgeProvider))
            .to.be.revertedWithCustomError(portfolioMain, "TokenNotSupported");
        await expect(portfolioMain.depositToken(owner.address, USDT, Utils.toWei('1001'), defaultBridgeProvider))
            .to.be.revertedWithCustomError(portfolioMain, "InsufficientBalance");
        debugLog("4.1 All ON_BEHALF_ROLE depositToken guards verified");
    });

    it("Should withdraw ERC20 token from portfolio to mainnet", async () => {
        debugLog("\n=== [Interactions Test 5] ERC20 Withdraw to Mainnet ===");
        await f.addToken(portfolioMain, portfolioSub, usdt, 0.5);
        await usdt.mint(owner.address, Utils.toWei(mint_amount));
        await usdt.approve(portfolioMain.address, Utils.toWei(deposit_amount));
        await portfolioMain.depositToken(owner.address, USDT, Utils.toWei(deposit_amount), 0);

        const withdrawal_amount = '100';
        const remaining_amount: number = Number(deposit_amount_less_fee) - parseFloat(withdrawal_amount);

        await expect(portfolioSub.connect(owner)["withdrawToken(address,bytes32,uint256,uint8,uint32)"](trader2.address, USDT, Utils.toWei(withdrawal_amount), 0, defaultDestinationChainId))
            .to.be.revertedWithCustomError(portfolioSub, "UnauthorizedSender");
        await expect(portfolioSub.connect(owner)["withdrawToken(address,bytes32,bytes32,uint256,uint8,uint32,bytes1)"](trader2.address, Utils.addressToBytes32(trader2.address), USDT, Utils.toWei(withdrawal_amount), 0, defaultDestinationChainId, Utils.emptyOptions()))
            .to.be.revertedWithCustomError(portfolioSub, "UnauthorizedSender");

        await expect(f.withdrawToken(portfolioSub, owner, USDT, token_decimals, '0'))
            .to.be.revertedWithCustomError(portfolioSub, "WithdrawBelowMinimum");
        await expect(f.withdrawToken(portfolioSub, owner, Utils.fromUtf8("NONE"), token_decimals, withdrawal_amount))
            .to.be.revertedWithCustomError(portfolioSub, "TokenNotSupported");

        await f.withdrawToken(portfolioSub, owner, USDT, token_decimals, withdrawal_amount);
        const res = await portfolioSub.getBalance(owner.address, USDT);
        const ownerUsdt = await usdt.balanceOf(owner.address);
        debugLog("5.1 After 100 USDT withdraw -> subnet total:", fmt(res.total), "| owner wallet USDT:", fmt(ownerUsdt));
        expect(parseFloat(Utils.fromWei(res.total)).toFixed(12)).to.equal(remaining_amount.toFixed(12));
        expect(parseFloat(Utils.fromWei(res.available)).toFixed(12)).to.equal(remaining_amount.toFixed(12));
        expect(ownerUsdt).to.equal(Utils.toWei(mint_amount).sub(Utils.toWei(deposit_amount)).add(Utils.toWei(withdrawal_amount)));
    });

    it("Should withdraw AVAX from portfolio to mainnet", async () => {
        debugLog("\n=== [Interactions Test 6] Native AVAX Withdraw to Mainnet ===");
        const initial_amount = await owner.getBalance();

        const tx: any = await f.depositNative(portfolioMain, owner, deposit_amount.toString());
        const txRes: any = await tx.wait();

        const withdrawal_amount = '100';
        const remaining_amount: number = Number(deposit_amount_less_fee) - parseFloat(withdrawal_amount);

        await expect(portfolioSub.connect(owner)["withdrawToken(address,bytes32,uint256,uint8,uint32)"](trader2.address, Utils.fromUtf8("AVAX"), Utils.toWei(withdrawal_amount), 0, defaultDestinationChainId))
            .to.be.revertedWithCustomError(portfolioSub, "UnauthorizedSender");
        await expect(portfolioSub.connect(owner)["withdrawToken(address,bytes32,bytes32,uint256,uint8,uint32,bytes1)"](trader2.address, Utils.addressToBytes32(trader2.address), Utils.fromUtf8("AVAX"), Utils.toWei(withdrawal_amount), 0, defaultDestinationChainId, Utils.emptyOptions()))
            .to.be.revertedWithCustomError(portfolioSub, "UnauthorizedSender");
        await expect(f.withdrawToken(portfolioSub, owner, Utils.fromUtf8("AVAX"), token_decimals, '0'))
            .to.be.revertedWithCustomError(portfolioSub, "WithdrawBelowMinimum");
        await expect(f.withdrawToken(portfolioSub, owner, Utils.fromUtf8("NONE"), token_decimals, withdrawal_amount))
            .to.be.revertedWithCustomError(portfolioSub, "TokenNotSupported");

        await f.withdrawToken(portfolioSub, owner, Utils.fromUtf8("AVAX"), token_decimals, withdrawal_amount);
        const res = await portfolioSub.getBalance(owner.address, Utils.fromUtf8("AVAX"));
        const ownerBalAfter = await owner.getBalance();
        debugLog("6.1 After 100 AVAX withdraw -> subnet total:", fmt(res.total), "| owner AVAX:", fmt(ownerBalAfter));
        expect(parseFloat(Utils.fromWei(res.total)).toFixed(12)).to.equal(remaining_amount.toFixed(12));
        expect(parseFloat(Utils.fromWei(res.available)).toFixed(12)).to.equal(remaining_amount.toFixed(12));

        expect(ownerBalAfter.toString().slice(0, 6)).to.equal(
            ethers.BigNumber.from(initial_amount)
                .sub(Utils.toWei(deposit_amount))
                .add(Utils.toWei(withdrawal_amount))
                .sub(txRes.effectiveGasPrice.mul(txRes.gasUsed))
                .toString().slice(0, 6)
        );
    });

    it("Should send Gas Token if it is not enough", async () => {
        debugLog("\n=== [Interactions Test 7] AutoGas Replenishment ===");
        const { other1 } = await f.getAccounts();
        await f.addToken(portfolioMain, portfolioSub, usdt, 0.1);

        await usdt.mint(other1.address, ethers.utils.parseEther("1000"));
        await gasStation.setGasAmount(ethers.utils.parseEther("10"));

        const balance1 = await other1.getBalance();
        const value1 = balance1.sub(ethers.utils.parseEther("10"));
        await other1.sendTransaction({
            to: owner.address,
            value: value1,
            gasPrice: ethers.utils.parseUnits('8', 'gwei')
        });

        expect((await portfolioSub.getBalance(other1.address, ALOT)).total).to.be.equal(0);

        const beforeBalance = await other1.getBalance();
        await usdt.connect(other1).approve(portfolioMain.address, Utils.parseUnits("500", token_decimals));
        const tx = await portfolioMain.connect(other1).depositToken(other1.address, USDT, Utils.parseUnits("500", token_decimals), 0);
        const receipt = await tx.wait();

        const curBal = await other1.getBalance();
        debugLog("7.1 curBal:", fmt(curBal), "| beforeBalance:", fmt(beforeBalance), "| gasUsed:", fmt(receipt.effectiveGasPrice.mul(receipt.gasUsed)));

        expect(curBal.add(receipt.effectiveGasPrice.mul(receipt.gasUsed))).to.be.lt(beforeBalance.toString());
        expect((await portfolioSub.getBalance(other1.address, USDT)).total).to.be.equal(Utils.parseUnits("500", token_decimals));
        expect((await portfolioSub.getBalance(await portfolioSub.getTreasury(), USDT)).available).to.be.equal(0);
    });

    it("Should reduce bridge fee during AVAX deposit and withdraw & collect them", async () => {
        debugLog("\n=== [Interactions Test 8] AVAX Bridge Fee Deduction & Collection ===");
        const bridgeFee = Utils.toWei("0.01");

        await portfolioMain.setBridgeParam(Utils.fromUtf8("AVAX"), bridgeFee, ethers.utils.parseUnits('0.1', token_decimals), true);
        await portfolioBridgeSub.grantRole(await portfolioBridgeSub.BRIDGE_ADMIN_ROLE(), owner.address);
        await portfolioBridgeSub.setBridgeFees(defaultDestinationChainId, [Utils.fromUtf8("AVAX")], [bridgeFee]);

        await portfolioMain.connect(owner).pause();
        await expect(f.depositNative(portfolioMain, trader1, "0.009")).to.be.revertedWith("Pausable: paused");
        await portfolioMain.connect(owner).unpause();

        await expect(f.depositNative(portfolioMain, trader1, "0.009"))
            .to.be.revertedWithCustomError(portfolioMain, "DepositBelowMinimum");

        await f.depositNative(portfolioMain, trader1, "10");
        const collected = await portfolioMain.bridgeFeeCollected(Utils.fromUtf8("AVAX"));
        debugLog("8.1 After 10 AVAX deposit -> bridgeFeeCollected:", fmt(collected));
        expect(collected.toString()).to.equal(bridgeFee);

        await expect(portfolioMain.connect(trader1).collectBridgeFees([Utils.fromUtf8("AVAX")]))
            .to.be.revertedWith(/AccessControl:/);

        const ownerBeforeBalance = await owner.getBalance();
        const ctx = await portfolioMain.collectBridgeFees([Utils.fromUtf8("AVAX")]);
        const creceipt: any = await ctx.wait();
        const ownerAfterBalance = await owner.getBalance();
        debugLog("8.2 Collected bridge fees:", fmt(ownerAfterBalance.add(creceipt.gasUsed.mul(creceipt.effectiveGasPrice)).sub(ownerBeforeBalance)));

        expect(ownerAfterBalance.add((creceipt.gasUsed).mul(creceipt.effectiveGasPrice)).sub(ownerBeforeBalance).toString()).to.equal(bridgeFee);
        expect((await portfolioSub.getBalance(trader1.address, Utils.fromUtf8("AVAX"))).total.toString())
            .to.equal(ethers.utils.parseEther("10").sub(ethers.BigNumber.from(bridgeFee)).toString());

        await expect(f.withdrawToken(portfolioSub, trader1, Utils.fromUtf8("AVAX"), 18, "0.009"))
            .to.be.revertedWithCustomError(portfolioSub, "WithdrawBelowMinimum");
        await expect(f.withdrawToken(portfolioSub, trader1, Utils.fromUtf8("AVAX"), 18, "0.01"))
            .to.be.revertedWithCustomError(portfolioSub, "WithdrawBelowMinimum");

        const beforeBalance = await trader1.getBalance();
        const tx = await f.withdrawToken(portfolioSub, trader1, Utils.fromUtf8("AVAX"), 18, "5");
        const receipt = await tx.wait();
        const afterBalance = await trader1.getBalance();
        debugLog("8.3 After 5 AVAX withdraw -> net received:", fmt(afterBalance.add(receipt.gasUsed.mul(receipt.effectiveGasPrice)).sub(beforeBalance)));

        expect((await portfolioSub.getBalance(await portfolioSub.getTreasury(), Utils.fromUtf8("AVAX"))).total.toString()).to.equal(bridgeFee);
        expect(afterBalance.add((receipt.gasUsed).mul(receipt.effectiveGasPrice)).sub(beforeBalance).toString())
            .to.equal(ethers.utils.parseEther("5").sub(ethers.BigNumber.from(bridgeFee)).toString());
    });

    it("Should reduce bridge fee during ALOT deposit and withdraw & collect them", async () => {
        debugLog("\n=== [Interactions Test 9] ALOT Bridge Fee Deduction & Collection ===");
        const bridgeFee = Utils.toWei("0.01");

        await alot.mint(trader1.address, ethers.utils.parseUnits('100', alot_token_decimals));
        await portfolioMain.setBridgeParam(ALOT, bridgeFee, ethers.utils.parseUnits('1', token_decimals), true);

        await portfolioBridgeSub.grantRole(await portfolioBridgeSub.BRIDGE_ADMIN_ROLE(), owner.address);
        await portfolioBridgeSub.setBridgeFees(defaultDestinationChainId, [ALOT], [bridgeFee]);
        await portfolioMain.collectBridgeFees([ALOT]);
        expect(await portfolioBridgeSub.getBridgeFee(0, defaultDestinationChainId, ALOT, 0, trader1.address, Utils.emptyOptions())).to.be.equal(bridgeFee);
        expect((await portfolioMain.bridgeParams(ALOT)).gasSwapRatio).to.be.equal(ethers.utils.parseUnits('1', alot_token_decimals));
        expect((await portfolioSub.bridgeParams(ALOT)).gasSwapRatio).to.be.equal(ethers.utils.parseUnits('1', alot_token_decimals));

        await expect(f.depositToken(portfolioMain, trader1, alot, alot_token_decimals, ALOT, '1'))
            .to.be.revertedWithCustomError(portfolioMain, "DepositBelowMinimum");

        await f.depositToken(portfolioMain, trader1, alot, alot_token_decimals, ALOT, "10");

        await expect(portfolioMain.connect(trader1).collectBridgeFees([ALOT])).to.be.revertedWith(/AccessControl:/);
        await expect(portfolioMain.collectBridgeFees([USDT])).to.be.revertedWithCustomError(portfolioMain, "TokenNotSupported");

        const ownerTokenBeforeBalance = await alot.balanceOf(owner.address);
        await portfolioMain.collectBridgeFees([ALOT]);
        const ownerTokenAfterBalance = await alot.balanceOf(owner.address);
        debugLog("9.1 Collected ALOT bridge fee:", fmt(ownerTokenAfterBalance.sub(ownerTokenBeforeBalance)));
        expect(ownerTokenAfterBalance.sub(ownerTokenBeforeBalance).toString()).to.equal(bridgeFee);

        expect((await portfolioSub.getBalance(trader1.address, ALOT)).total.toString())
            .to.equal(ethers.utils.parseEther("10").sub(ethers.BigNumber.from(bridgeFee)).toString());

        const traderTokenBeforeBalance = await alot.balanceOf(trader1.address);
        await expect(f.withdrawToken(portfolioSub, trader1, ALOT, alot_token_decimals, "0.01"))
            .to.be.revertedWithCustomError(portfolioSub, "WithdrawBelowMinimum");

        await f.withdrawToken(portfolioSub, trader1, ALOT, alot_token_decimals, "5");
        const traderTokenAfterBalance = await alot.balanceOf(trader1.address);
        debugLog("9.2 After 5 ALOT withdraw -> net received:", fmt(traderTokenAfterBalance.sub(traderTokenBeforeBalance)));

        expect((await portfolioSub.getBalance(await portfolioSub.getTreasury(), ALOT)).total.toString()).to.equal(bridgeFee);
        expect(traderTokenAfterBalance.sub(traderTokenBeforeBalance).toString())
            .to.equal(ethers.utils.parseEther("5").sub(ethers.BigNumber.from(bridgeFee)).toString());
    });

    it("Should not deposit if it the parameters are incorrect", async () => {
        debugLog("\n=== [Interactions Test 10] Unauthorized Deposit Sender Guards ===");
        await expect(portfolioMain.connect(trader1).depositNative(
            trader2.address,
            0,
            { value: ethers.utils.parseEther("1") }
        )).to.be.revertedWithCustomError(portfolioMain, "UnauthorizedSender");

        await usdt.mint(trader1.address, ethers.utils.parseEther("100"));
        await usdt.connect(trader1).approve(portfolioMain.address, ethers.utils.parseEther("100"));

        await expect(portfolioMain.connect(trader1).depositToken(
            trader2.address,
            USDT,
            ethers.utils.parseEther("1"),
            0
        )).to.be.revertedWithCustomError(portfolioMain, "UnauthorizedSender");
        debugLog("10.1 Unauthorized depositNative & depositToken reverted");
    });

    it("Should not deposit if the amount is less than gasSwapRatios", async () => {
        debugLog("\n=== [Interactions Test 11] DepositBelowMinimum Guards ===");
        await portfolioMain.setBridgeParam(Utils.fromUtf8("AVAX"), 0, ethers.utils.parseEther("10"), true);
        await portfolioSub.setBridgeParam(Utils.fromUtf8("AVAX"), 0, ethers.utils.parseEther("10"), true);

        await expect(f.depositNative(portfolioMain, trader1, "9"))
            .to.be.revertedWithCustomError(portfolioMain, "DepositBelowMinimum");
        await alot.mint(trader1.address, ethers.utils.parseEther("100"));

        const minDepAmnt = ethers.utils.formatEther(await portfolioMain.getMinDepositAmount(ALOT));
        debugLog("11.1 ALOT minDepositAmount:", minDepAmnt);

        await expect(f.depositToken(portfolioMain, trader1, alot, alot_token_decimals, ALOT, minDepAmnt))
            .to.be.revertedWithCustomError(portfolioMain, "DepositBelowMinimum");
    });

    it("Should not deposit or withdraw if the bridge is not enabled", async () => {
        debugLog("\n=== [Interactions Test 12] Disabled Bridge Provider Guards ===");
        const { cChain, dexalotSubnet } = f.getChains();
        const bridge = 1; // Celer
        const celerMockMain = await f.deployLZV2App(lzEndpointMain, true);
        await celerMockMain.setPortfolioBridge(portfolioBridgeMain.address);
        const celerMockSub = await f.deployLZV2App(lzEndpointSub, true);
        await celerMockSub.setPortfolioBridge(portfolioBridgeSub.address);

        await portfolioBridgeMain.enableBridgeProvider(bridge, celerMockMain.address);
        await portfolioBridgeSub.enableBridgeProvider(bridge, celerMockSub.address);
        await f.setRemoteBridges(portfolioBridgeMain, portfolioBridgeSub, lzEndpointMain, lzEndpointSub, celerMockMain, celerMockSub, cChain, dexalotSubnet, false, false, 400000, bridge);
        await portfolioBridgeMain.enableBridgeProvider(bridge, ethers.constants.AddressZero);
        await portfolioBridgeSub.enableBridgeProvider(bridge, ethers.constants.AddressZero);

        await alot.mint(trader1.address, ethers.utils.parseEther("100"));
        await f.depositToken(portfolioMain, trader1, alot, alot_token_decimals, ALOT, "50");

        await portfolioBridgeMain.enableBridgeProvider(bridge, ethers.constants.AddressZero);
        await expect(f.depositToken(portfolioMain, trader1, alot, alot_token_decimals, ALOT, "5", bridge))
            .to.be.revertedWithCustomError(portfolioBridgeMain, "BridgeNotEnabled");

        await portfolioBridgeMain.enableBridgeProvider(bridge, celerMockMain.address);
        await portfolioBridgeSub.enableBridgeProvider(bridge, ethers.constants.AddressZero);
        await f.depositNativeWithContractCall(portfolioMain, trader1, "5", bridge);
        await expect(portfolioBridgeSub.processPayload(bridge, cChain.chainListOrgId, "0x")).to.be.revertedWith(/AccessControl:/);

        await portfolioBridgeMain.enableBridgeProvider(bridge, celerMockMain.address);
        await portfolioBridgeSub.enableBridgeProvider(bridge, ethers.constants.AddressZero);
        await expect(f.withdrawToken(portfolioSub, trader1, ALOT, alot_token_decimals, "5", bridge))
            .to.be.revertedWithCustomError(portfolioBridgeSub, "BridgeNotEnabled");

        await portfolioBridgeMain.enableBridgeProvider(bridge, ethers.constants.AddressZero);
        await portfolioBridgeSub.enableBridgeProvider(bridge, celerMockSub.address);
        await f.withdrawToken(portfolioSub, trader1, ALOT, alot_token_decimals, "5", bridge);
        await expect(portfolioBridgeMain.processPayload(bridge, cChain.chainListOrgId, "0x")).to.be.revertedWith(/AccessControl:/);
        debugLog("12.1 All disabled bridge provider paths verified");
    });

    it("Should pause and unpause Portfolio deposit from the admin account", async function () {
        debugLog("\n=== [Interactions Test 13] pauseDeposit Admin Control ===");
        await f.addToken(portfolioMain, portfolioSub, usdt, 0.5);
        const defaultBridgeProvider = await portfolioMain.getDefaultBridgeProvider();

        await usdt.mint(owner.address, Utils.toWei(mint_amount));
        await expect(portfolioMain.connect(trader1).pauseDeposit(true)).to.be.revertedWith(/AccessControl:/);
        await expect(portfolioMain.connect(admin).pauseDeposit(true)).to.be.revertedWith(/AccessControl:/);

        await portfolioMain.grantRole(await portfolioMain.DEFAULT_ADMIN_ROLE(), admin.address);
        await portfolioMain.connect(admin).pauseDeposit(true);
        await expect(owner.sendTransaction({ to: portfolioMain.address, value: Utils.toWei('1000'), gasLimit: 1000000 }))
            .to.be.revertedWithCustomError(portfolioMain, "DepositsPaused");
        await expect(f.depositToken(portfolioMain, owner, usdt, token_decimals, USDT, '10'))
            .to.be.revertedWithCustomError(portfolioMain, "DepositsPaused");
        await portfolioMain.grantRole(await portfolioMain.ON_BEHALF_ROLE(), owner.address);
        await expect(portfolioMain.depositToken(trader1.address, USDT, Utils.toWei('10'), defaultBridgeProvider))
            .to.be.revertedWithCustomError(portfolioMain, "DepositsPaused");

        await portfolioMain.connect(admin).pauseDeposit(false);
        await expect(portfolioMain.depositToken(owner.address, USDT, 0, 0))
            .to.be.revertedWithCustomError(portfolioMain, "DepositBelowMinimum");
        await expect(portfolioMain.depositToken(owner.address, Utils.fromUtf8("NONE"), Utils.toWei('100'), 0))
            .to.be.revertedWithCustomError(portfolioMain, "TokenNotSupported");
        await expect(portfolioMain.depositToken(owner.address, USDT, Utils.toWei('1001'), 0))
            .to.be.revertedWithCustomError(portfolioMain, "InsufficientBalance");
        await expect(portfolioMain.depositToken(owner.address, USDT, 0, defaultBridgeProvider))
            .to.be.revertedWithCustomError(portfolioMain, "DepositBelowMinimum");
        await expect(portfolioMain.depositToken(owner.address, Utils.fromUtf8("NONE"), Utils.toWei('100'), defaultBridgeProvider))
            .to.be.revertedWithCustomError(portfolioMain, "TokenNotSupported");

        await f.depositNative(portfolioMain, owner, deposit_amount.toString());
        const bal = await portfolioSub.getBalance(owner.address, Utils.fromUtf8("AVAX"));
        debugLog("13.1 After unpausing deposits & depositing 200 AVAX -> subnet total:", fmt(bal.total));
        expect(bal.total).to.be.equal(Utils.toWei(deposit_amount));
        expect(bal.available).to.be.equal(Utils.toWei(deposit_amount));
    });

    it("Should add a trusted contract to Portfolio from the admin account", async function () {
        debugLog("\n=== [Interactions Test 14] TokenVesting Release to Portfolio ===");
        const start = await f.latestTime() + 10000;
        const cliff = 20000;
        const duration = 120000;
        const startPortfolioDeposits = start - 10000;
        const revocable = true;
        const percentage = 15;
        const period = 0;

        const factory: TokenVestingCloneFactory = await f.deployTokenVestingCloneFactory();
        await factory.createTokenVesting(trader2.address, start, cliff, duration, startPortfolioDeposits,
            revocable, percentage, period, portfolioMain.address, owner.address);
        const count = await factory.count();
        const tokenVesting: TokenVestingCloneable = TokenVestingCloneable.attach(await factory.getClone(count.sub(1)));

        await f.addToken(portfolioMain, portfolioSub, usdt, 0.5);
        await usdt.mint(owner.address, Utils.toWei('10000'));
        await expect(usdt.transfer(tokenVesting.address, Utils.toWei('1000')))
            .to.emit(usdt, "Transfer")
            .withArgs(owner.address, tokenVesting.address, Utils.toWei('1000'));

        await portfolioMain.grantRole(await portfolioMain.ON_BEHALF_ROLE(), tokenVesting.address);
        await ethers.provider.send("evm_increaseTime", [5000]);
        await ethers.provider.send("evm_mine", []);

        await usdt.connect(trader2).approve(tokenVesting.address, Utils.toWei('150'));
        await usdt.connect(trader2).approve(portfolioMain.address, Utils.toWei('150'));
        await tokenVesting.connect(trader2).releaseToPortfolio(usdt.address);
        const released = (await portfolioSub.getBalance(trader2.address, USDT))[0];
        debugLog("14.1 TokenVesting released to trader2 -> subnet USDT:", fmt(released));
        expect(released).to.equal(Utils.toWei('150'));
        expect(await usdt.balanceOf(trader2.address)).to.equal(0);
    });

    it("Should fail to withdraw to Solana if solana native not enabled on subnet", async function () {
        debugLog("\n=== [Interactions Test 15] Solana Withdrawal Guard ===");
        const symbol = Utils.fromUtf8("SOL");
        const quantity = ethers.utils.parseUnits("1", 9);
        const solChainId = f.getChains().solChain.chainListOrgId;
        const depositPayload = Utils.generatePayload(0, 1, 1, Utils.addressToBytes32(trader1.address), symbol, quantity, await f.latestTime(), Utils.emptyCustomData());

        await f.addTokenToPortfolioSub(portfolioSub, "SOL", "SOL", ethers.constants.AddressZero, 9, solChainId, 0);

        await portfolioBridgeSub.enableBridgeProvider(1, owner.address);
        await portfolioBridgeSub.processPayload(1, solChainId, depositPayload);

        await expect(portfolioSub.connect(trader1)['withdrawToken(address,bytes32,bytes32,uint256,uint8,uint32,bytes1)'](trader1.address, Utils.addressToBytes32(trader1.address), symbol, quantity, 1, solChainId, Utils.emptyOptions()))
            .to.be.revertedWithCustomError(portfolioBridgeSub, "SolanaTokenNotSupported");
        debugLog("15.1 Reverted with SolanaTokenNotSupported as expected");
    });
});
