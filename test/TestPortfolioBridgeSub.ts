/**
 * The test runner for Dexalot Portfolio Bridge Common
 */

import Utils from './utils';

import {
    PortfolioBridgeMain,
    PortfolioMain,
    PortfolioSub,
    PortfolioBridgeSub,
    MockToken,
    DelayedTransfers,
    InventoryManager,
    DefaultBridgeAppMock__factory,
} from '../typechain-types';

import * as f from "./MakeTestSuite";

import { expect } from "chai";
import { ethers } from "hardhat";
import { BigNumber } from 'ethers';
import { SignerWithAddress } from '@nomiclabs/hardhat-ethers/signers';

const DEBUG = false;
const debugLog = (...args: any[]) => {
    if (DEBUG) console.log(...args);
};

describe("Portfolio Bridge Sub", () => {
    let portfolioSub: PortfolioSub;
    let portfolioMain: PortfolioMain;
    let mock: MockToken;

    let portfolioBridgeSub: PortfolioBridgeSub;
    let portfolioBridgeMain: PortfolioBridgeMain;
    let delayedTransfers: DelayedTransfers;
    let inventoryManager: InventoryManager;

    let delayPeriod: number;
    let epochLength: number;
    let delayThreshold: BigNumber;
    let volumeCap: BigNumber;
    let trader1: SignerWithAddress;
    let trader2: SignerWithAddress;
    let owner: SignerWithAddress;
    let defaultDestinationChainId: number;

    const AVAX: string = Utils.fromUtf8("AVAX");
    const ALOT: string = Utils.fromUtf8("ALOT");

    before(async function () {
        const { owner: owner1, trader1: t1, trader2: t2 } = await f.getAccounts();
        owner = owner1;
        trader1 = t1;
        trader2 = t2;
        debugLog("Owner", owner.address);
        debugLog("Trader1", trader1.address);
        debugLog("Trader2", trader2.address);
        mock = await f.deployMockToken("MOCK", 18);
        const portfolioContracts = await f.deployCompleteAvaxPortfolio();
        if (DEBUG) {
            await f.printTokens([portfolioContracts.portfolioMain], portfolioContracts.portfolioSub, portfolioContracts.portfolioBridgeSub);
        }
    });

    beforeEach(async function () {
        const portfolioContracts = await f.deployCompleteAvaxPortfolio();
        portfolioMain = portfolioContracts.portfolioMain;
        portfolioSub = portfolioContracts.portfolioSub;
        portfolioBridgeMain = portfolioContracts.portfolioBridgeMainnet;
        portfolioBridgeSub = portfolioContracts.portfolioBridgeSub;
        delayedTransfers = portfolioContracts.delayedTransfers;
        inventoryManager = portfolioContracts.inventoryManager;

        delayPeriod = 10000;
        epochLength = 100000;
        delayThreshold = ethers.utils.parseEther("0.5");
        volumeCap = ethers.utils.parseEther("1");
        defaultDestinationChainId = await portfolioBridgeSub.getDefaultDestinationChain();
    });

    it("Should call VERSION() correctly", async () => {
        // PortfolioBridgeSub
        const VERSION_SUB = await portfolioBridgeSub.VERSION();
        const [majorS, minorS, patchS] = (Utils.toUtf8(VERSION_SUB)).split(".");
        expect(parseInt(majorS) + parseInt(minorS) + parseInt(patchS)).to.greaterThan(0);

        // PortfolioBridge
        const VERSION_MAIN = await portfolioBridgeMain.VERSION();
        const [majorM, minorM, patchM] = (Utils.toUtf8(VERSION_MAIN)).split(".");
        expect(parseInt(majorM) + parseInt(minorM) + parseInt(patchM)).to.greaterThan(0);
        debugLog("[PBS Test 1] VERSION_SUB:", Utils.toUtf8(VERSION_SUB), "VERSION_MAIN:", Utils.toUtf8(VERSION_MAIN));
    });

    it("Should return portfolio address", async () => {
        expect(await portfolioBridgeSub.getPortfolio()).to.equal(portfolioSub.address);
        expect(await portfolioBridgeMain.getPortfolio()).to.equal(portfolioMain.address);
        debugLog("[PBS Test 2] portfolioSub:", portfolioSub.address, "portfolioMain:", portfolioMain.address);
    });

    it("Should set portfolio and remove the first in the second set", async () => {
        const newPortfolioSub = await f.deployPortfolioSub("ALOT");
        await expect(portfolioBridgeSub.setPortfolio(newPortfolioSub.address))
            .to.emit(portfolioBridgeSub, "RoleRevoked")
            .to.emit(portfolioBridgeSub, "RoleGranted");
        debugLog("[PBS Test 3] Updated portfolioSub to:", await portfolioBridgeSub.getPortfolio());
    });

    it("Default Destination should be set to Cchain", async () => {
        const { cChain } = f.getChains();
        const dst = await portfolioBridgeSub.getDefaultDestinationChain();
        expect(dst).to.be.equal(cChain.chainListOrgId);
        debugLog("[PBS Test 4] Default destination chainId:", dst);
    });

    it("Should use addToken correctly for native coin", async () => {
        const ALOT = Utils.fromUtf8("ALOT");
        const tokenDecimals = 18;
        const auctionMode: any = 0;
        const { cChain, dexalotSubnet } = f.getChains();
        // fail for non-privileged role
        await expect(portfolioBridgeSub.connect(trader1).addToken(ALOT, ethers.constants.AddressZero, cChain.chainListOrgId, tokenDecimals, tokenDecimals, auctionMode, ALOT, 0))
            .to.be.revertedWithCustomError(portfolioBridgeSub, "UnauthorizedCaller");

        expect((await portfolioBridgeSub.getTokenList()).length).to.equal(2);
        // silent fail / do nothing if native token is already added
        await portfolioBridgeSub.addToken(ALOT, ethers.constants.AddressZero, dexalotSubnet.chainListOrgId, tokenDecimals, tokenDecimals, auctionMode, ALOT, 0);
        // Both AVAX & ALOT are added by default
        expect((await portfolioBridgeSub.getTokenList()).length).to.equal(2);
        const tdet = await portfolioBridgeSub.getTokenDetails(Utils.fromUtf8("ALOT" + dexalotSubnet.chainListOrgId));
        expect(tdet.decimals).to.equal(tokenDecimals);
        expect(tdet.tokenAddress).to.equal(ethers.constants.AddressZero);
        expect(tdet.auctionMode).to.equal(auctionMode);
        expect(tdet.srcChainId).to.equal(dexalotSubnet.chainListOrgId);
        expect(tdet.symbol).to.equal(ALOT);
        expect(tdet.symbolId).to.equal(Utils.fromUtf8("ALOT" + dexalotSubnet.chainListOrgId));

        // Add ALOT from another chain
        const ALOT_ADDRESS = "0x5498BB86BC934c8D34FDA08E81D444153d0D06aD";
        const srcChainId2 = cChain.chainListOrgId;
        await portfolioBridgeSub.addToken(ALOT, ALOT_ADDRESS, srcChainId2, tokenDecimals, tokenDecimals, auctionMode, ALOT, 0);
        const tokenCount = (await portfolioBridgeSub.getTokenList()).length;
        expect(tokenCount).to.equal(3);

        const tdet2 = await portfolioBridgeSub.getTokenDetails(Utils.fromUtf8("ALOT" + srcChainId2));
        expect(tdet2.decimals).to.equal(tokenDecimals);
        expect(tdet2.tokenAddress).to.equal(ALOT_ADDRESS);
        expect(tdet2.auctionMode).to.equal(auctionMode);
        expect(tdet2.srcChainId).to.equal(srcChainId2);
        expect(tdet2.symbol).to.equal(ALOT);
        expect(tdet2.symbolId).to.equal(Utils.fromUtf8("ALOT" + srcChainId2));
        debugLog("[PBS Test 5] Native addToken -> tokenCount:", tokenCount, "srcChainId2:", srcChainId2, "decimals:", tdet2.decimals);
    });

    it("Should use addToken correctly for ERC20 tokens", async () => {
        const MOCK = Utils.fromUtf8(await mock.symbol());
        const srcChainId = 1;
        const tokenDecimals = await mock.decimals();
        const auctionMode: any = 0;

        // fail for non-privileged role
        await expect(portfolioBridgeSub.connect(trader1).addToken(MOCK, mock.address, srcChainId, tokenDecimals, tokenDecimals, auctionMode, MOCK, 0))
            .to.be.revertedWithCustomError(portfolioBridgeSub, "UnauthorizedCaller");

        // fail if token is not in Portfolio common symbols
        await expect(portfolioBridgeSub.addToken(MOCK, mock.address, srcChainId, tokenDecimals, tokenDecimals, auctionMode, MOCK, 0))
            .to.be.revertedWithCustomError(portfolioBridgeSub, "SubnetSymbolMismatch");

        // succeed for default admin role
        await portfolioSub.addToken(MOCK, mock.address, srcChainId, tokenDecimals, tokenDecimals, auctionMode, '0', ethers.utils.parseUnits('0.5', tokenDecimals), MOCK);
        expect((await portfolioBridgeSub.getTokenList()).length).to.equal(3);
        await portfolioBridgeSub.addToken(MOCK, mock.address, srcChainId, tokenDecimals, tokenDecimals, auctionMode, MOCK, 0);
        const tdet = await portfolioBridgeSub.getTokenDetails(Utils.fromUtf8("MOCK" + 1));
        expect(tdet.decimals).to.equal(tokenDecimals);
        expect(tdet.tokenAddress).to.equal(mock.address);
        expect(tdet.auctionMode).to.equal(auctionMode);
        expect(tdet.srcChainId).to.equal(srcChainId);
        expect(tdet.symbol).to.equal(MOCK);
        expect(tdet.symbolId).to.equal(Utils.fromUtf8("MOCK" + srcChainId));

        // silent fail / do nothing if ERC20 token is already added
        await portfolioBridgeSub.addToken(MOCK, mock.address, srcChainId, tokenDecimals, tokenDecimals, auctionMode, MOCK, 0);
        const finalCount = (await portfolioBridgeSub.getTokenList()).length;
        expect(finalCount).to.equal(3);
        debugLog("[PBS Test 6] ERC20 addToken -> tokenCount:", finalCount, "srcChainId:", srcChainId, "decimals:", tdet.decimals);
    });

    it("Should use removeToken correctly for native coins", async () => {
        const ALOT = Utils.fromUtf8("ALOT");
        const srcChainId = await portfolioSub.getChainId();
        const tokenDecimals = await mock.decimals();
        const auctionMode: any = 0;

        await portfolioBridgeSub.addToken(ALOT, ethers.constants.AddressZero, srcChainId, tokenDecimals, tokenDecimals, auctionMode, ALOT, 0);
        expect(await portfolioBridgeSub.getTokenList()).to.include(Utils.fromUtf8("ALOT" + srcChainId));

        // fail not paused
        await expect(portfolioBridgeSub.connect(trader1).removeToken(ALOT, srcChainId, ALOT))
            .to.be.revertedWith("Pausable: not paused");

        await portfolioBridgeSub.grantRole(await portfolioBridgeSub.BRIDGE_USER_ROLE(), trader1.address);
        await portfolioBridgeSub.connect(trader1).pause();

        // fail for non-privileged role
        await expect(portfolioBridgeSub.connect(trader2).removeToken(ALOT, srcChainId, ALOT))
            .to.be.revertedWithCustomError(portfolioBridgeSub, "UnauthorizedCaller");

        // Add ALOT with the mainnet chain id (use portfolioBridgeMain.address to mock ALOT address)
        await portfolioBridgeSub.addToken(ALOT, portfolioBridgeMain.address, 5555, tokenDecimals, tokenDecimals, auctionMode, ALOT, 0);

        // Remove with BRIDGE_USER_ROLE
        await portfolioBridgeSub.connect(trader1).removeToken(ALOT, 5555, ALOT);
        expect(await portfolioBridgeSub.getTokenList()).to.not.include(Utils.fromUtf8("ALOT" + '5555'));

        // Add ALOT with the mainnet chain id again
        await portfolioBridgeSub.addToken(ALOT, portfolioBridgeMain.address, 5555, tokenDecimals, tokenDecimals, auctionMode, ALOT, 0);
        expect(await portfolioBridgeSub.getTokenList()).to.include(Utils.fromUtf8("ALOT" + '5555'));
        // Remove ALOT from chain 5555 with DEFAULT_ADMIN_ROLE
        await portfolioBridgeSub.removeToken(ALOT, 5555, ALOT);
        expect(await portfolioBridgeSub.getTokenList()).to.not.include(Utils.fromUtf8("ALOT" + '5555'));
        // Silent fail for ALOT with non-existent chain
        await portfolioBridgeSub.removeToken(ALOT, 888, ALOT);

        // silent fail for default admin role as you cannot remove native token
        await portfolioBridgeSub.removeToken(Utils.fromUtf8("ALOT" + srcChainId), srcChainId, ALOT);

        const tokenList = await portfolioBridgeSub.getTokenList();
        expect(tokenList).to.include(Utils.fromUtf8("ALOT" + srcChainId));
        debugLog("[PBS Test 7] Native removeToken -> srcChainId:", srcChainId, "remainingCount:", tokenList.length);
    });

    it("Should use removeToken correctly for ERC20 tokens", async () => {
        const MOCK = Utils.fromUtf8(await mock.symbol());
        const srcChainId = 1;
        const tokenDecimals = 18;
        const auctionMode: any = 0;

        await portfolioSub.addToken(MOCK, mock.address, srcChainId, tokenDecimals, tokenDecimals, auctionMode, '0', ethers.utils.parseUnits('0.5', tokenDecimals), MOCK);
        expect((await portfolioBridgeSub.getTokenList()).length).to.equal(3);  // ALOT + AVAX + MOCK
        expect(await portfolioBridgeSub.getTokenList()).to.include(Utils.fromUtf8("MOCK" + srcChainId));

        // fail not paused
        await expect(portfolioBridgeSub.connect(trader1).removeToken(MOCK, srcChainId, MOCK))
            .to.be.revertedWith("Pausable: not paused");

        // fail for non-privileged role
        await portfolioBridgeSub.grantRole(await portfolioBridgeSub.BRIDGE_USER_ROLE(), owner.address);
        await portfolioBridgeSub.pause();
        await expect(portfolioBridgeSub.connect(trader1).removeToken(MOCK, srcChainId, MOCK))
            .to.be.revertedWithCustomError(portfolioBridgeSub, "UnauthorizedCaller");

        // succeed for default admin role
        await portfolioBridgeSub.removeToken(MOCK, srcChainId, MOCK);
        const tokenList = await portfolioBridgeSub.getTokenList();
        expect(tokenList).to.not.include(Utils.fromUtf8("MOCK" + srcChainId));
        debugLog("[PBS Test 8] ERC20 removeToken -> remainingCount:", tokenList.length);
    });

    it("Should refund native", async () => {
        const { owner } = await f.getAccounts();

        const bridgeBalance = await ethers.provider.getBalance(portfolioBridgeSub.address);
        const userBalance = await owner.getBalance();

        const tx = await portfolioBridgeSub.refundNative();
        const receipt: any = await tx.wait();

        const userBalanceAfter = await owner.getBalance();
        expect(userBalanceAfter.add(receipt.gasUsed.mul(receipt.effectiveGasPrice)).sub(bridgeBalance)).to.equal(userBalance);
        debugLog("[PBS Test 9] refundNative -> bridgeBalance swept:", bridgeBalance.toString(), "gasUsed:", receipt.gasUsed.toString());
    });

    it("Should pause and unpause", async () => {
        const { owner } = await f.getAccounts();

        await expect(portfolioBridgeSub.pause()).to.be.revertedWith(/AccessControl:/);
        await expect(portfolioBridgeSub.unpause()).to.be.revertedWith(/AccessControl:/);

        await portfolioBridgeSub.grantRole(await portfolioBridgeSub.BRIDGE_USER_ROLE(), owner.address);
        await portfolioBridgeSub.pause();
        expect(await portfolioBridgeSub.paused()).to.be.true;

        await portfolioBridgeSub.unpause();
        expect(await portfolioBridgeSub.paused()).to.be.false;
        debugLog("[PBS Test 10] Pause/unpause verified");
    });

    it("Should return bridge status", async () => {
        expect(await portfolioBridgeSub.isBridgeProviderEnabled(0)).to.be.true;
        expect(await portfolioBridgeSub.isBridgeProviderEnabled(1)).to.be.false;
        debugLog("[PBS Test 11] Bridge status -> LZ: true, ICM: false");
    });

    it("Should have gas Swap Amount 1 and bridgeFee 0 for AVAX in PortfolioBridgeSub", async () => {
        // Avax is added with 0 gas in the subnet
        let params2 = await portfolioSub.bridgeParams(AVAX);
        expect(params2.gasSwapRatio).to.equal(Utils.toWei("0"));
        expect(params2.fee).to.equal(0);
        expect(params2.usedForGasSwap).to.equal(false);

        // Fail for non-bridge admin
        await expect(portfolioBridgeSub.setBridgeParam(AVAX, Utils.toWei("0.3"), Utils.toWei("0"), true)).to.be.revertedWith(/AccessControl:/);
        // give BRIDGE_ADMIN to owner
        await portfolioBridgeSub.grantRole(await portfolioBridgeSub.BRIDGE_ADMIN_ROLE(), owner.address);
        await expect(portfolioBridgeSub.setBridgeParam(AVAX, Utils.toWei("0.3"), Utils.toWei("0"), true))
            .to.be.revertedWithCustomError(portfolioSub, "InvalidGasSwapRatio");
        await portfolioBridgeSub.setBridgeParam(AVAX, Utils.toWei("0.2"), Utils.toWei("0.1"), true);
        params2 = await portfolioSub.bridgeParams(AVAX);
        expect(params2.gasSwapRatio).to.equal(Utils.toWei("0.1"));
        expect(params2.fee).to.equal(Utils.toWei("0.2"));
        expect(params2.usedForGasSwap).to.equal(true);
        debugLog("[PBS Test 12] bridgeParams -> fee:", params2.fee.toString(), "gasSwapRatio:", params2.gasSwapRatio.toString());
    });

    it("Should revoke role", async () => {
        const { owner, admin } = await f.getAccounts();
        await expect(portfolioBridgeSub.revokeRole(await portfolioBridgeSub.DEFAULT_ADMIN_ROLE(), owner.address))
            .to.be.revertedWithCustomError(portfolioBridgeSub, "CannotRemoveLastAdmin");

        await portfolioBridgeSub.grantRole(await portfolioBridgeSub.DEFAULT_ADMIN_ROLE(), admin.address);

        await expect(portfolioBridgeSub.revokeRole(await portfolioBridgeSub.DEFAULT_ADMIN_ROLE(), admin.address))
            .to.emit(portfolioBridgeSub, "RoleUpdated")
            .withArgs("PORTFOLIOBRIDGE", "REMOVE-ROLE", await portfolioBridgeSub.DEFAULT_ADMIN_ROLE(), admin.address);
        debugLog("[PBS Test 13] Role revocation & CannotRemoveLastAdmin verified");
    });

    it("Should not revoke role if it is the only member or portfolio", async () => {
        const { owner } = await f.getAccounts();

        await expect(portfolioBridgeSub.revokeRole(await portfolioBridgeSub.BRIDGE_USER_ROLE(), owner.address))
            .to.be.revertedWithCustomError(portfolioBridgeSub, "CannotRemoveLastBridgeUser");
        await portfolioBridgeSub.grantRole(await portfolioBridgeSub.BRIDGE_USER_ROLE(), owner.address);
        await expect(portfolioBridgeSub.revokeRole(await portfolioBridgeSub.BRIDGE_USER_ROLE(), owner.address))
            .to.emit(portfolioBridgeSub, "RoleUpdated")
            .withArgs("PORTFOLIOBRIDGE", "REMOVE-ROLE", await portfolioBridgeSub.BRIDGE_USER_ROLE(), owner.address);
        debugLog("[PBS Test 14] CannotRemoveLastBridgeUser guard verified");
    });

    it("Should set delayPeriod correctly", async () => {
        await expect(delayedTransfers.setDelayPeriod(delayPeriod))
            .to.emit(delayedTransfers, "DelayPeriodUpdated")
            .withArgs(delayPeriod);

        const actual = await delayedTransfers.delayPeriod();
        expect(actual).to.equal(delayPeriod);
        debugLog("[PBS Test 15] delayPeriod set:", actual.toString());
    });

    it("Should set delayedTransfers correctly", async () => {
        await expect(portfolioBridgeSub.connect(trader1).setDelayedTransfer(delayedTransfers.address))
            .to.be.revertedWith(/AccessControl:/);
        // success for owner
        await portfolioBridgeSub.setDelayedTransfer(delayedTransfers.address);
        debugLog("[PBS Test 16] delayedTransfers set:", await portfolioBridgeSub.delayedTransfers());
    });

    it("Should set epochLength correctly", async () => {
        await expect(delayedTransfers.setEpochLength(epochLength))
            .to.emit(delayedTransfers, "EpochLengthUpdated")
            .withArgs(epochLength);

        const actual = await delayedTransfers.epochLength();
        expect(actual).to.equal(epochLength);
        debugLog("[PBS Test 17] epochLength set:", actual.toString());
    });

    it("Should set epochVolumeCaps correctly", async () => {
        await expect(delayedTransfers.setEpochVolumeCaps(
            [AVAX],
            [volumeCap.toString()]
        ))
            .to.emit(delayedTransfers, "EpochVolumeUpdated")
            .withArgs(
                AVAX,
                volumeCap.toString()
            );

        const actual = await delayedTransfers.epochVolumeCaps(AVAX);
        expect(actual).to.equal(volumeCap);
        debugLog("[PBS Test 18] epochVolumeCap(AVAX):", actual.toString());
    });

    it("Should set delayThresholds correctly", async () => {
        await expect(delayedTransfers.setDelayThresholds(
            [AVAX],
            [delayThreshold.toString()]
        ))
            .to.emit(delayedTransfers, "DelayThresholdUpdated")
            .withArgs(
                AVAX,
                delayThreshold.toString()
            );

        const actual = await delayedTransfers.delayThresholds(AVAX);
        expect(actual).to.equal(delayThreshold);
        debugLog("[PBS Test 19] delayThreshold(AVAX):", actual.toString());
    });

    it("Should not set delayThresholds, epochVolumeCaps if lengths are not match", async () => {
        await expect(delayedTransfers.setDelayThresholds(
            [AVAX, ALOT],
            [delayThreshold.toString()]
        ))
            .to.be.revertedWith("PB-LENM-01");

        await expect(delayedTransfers.setEpochVolumeCaps(
            [AVAX, ALOT],
            [volumeCap.toString()]
        ))
            .to.be.revertedWith("PB-LENM-01");
        debugLog("[PBS Test 20] DelayedTransfers length mismatch checks verified");
    });

    it("Should not let not-owner to call delayedTransfers functions", async () => {
        await expect(delayedTransfers.connect(trader1).setDelayPeriod(delayPeriod))
            .to.be.revertedWith(/AccessControl:/);

        await expect(delayedTransfers.connect(trader1).setEpochLength(epochLength))
            .to.be.revertedWith(/AccessControl:/);

        await expect(delayedTransfers.connect(trader1).setDelayThresholds(
            [AVAX],
            [delayThreshold.toString()]
        ))
            .to.be.revertedWith(/AccessControl:/);

        await expect(delayedTransfers.connect(trader1).setEpochVolumeCaps(
            [AVAX],
            [volumeCap.toString()]
        ))
            .to.be.revertedWith(/AccessControl:/);

        const xfer = {
            nonce: 0,
            transaction: 1,
            trader: Utils.addressToBytes32(trader1.address),
            symbol: AVAX,
            quantity: ethers.utils.parseEther("0.5"),
            timestamp: BigNumber.from(await f.latestTime()),
            customdata: Utils.emptyCustomData()
        };

        await expect(delayedTransfers.connect(trader1).checkThresholds(xfer, defaultDestinationChainId)).to.be.revertedWith(/AccessControl:/);

        await expect(delayedTransfers.connect(trader1).executeDelayedTransfer(ethers.constants.HashZero))
            .to.be.revertedWith(/AccessControl:/);

        await expect(delayedTransfers.connect(trader1).updateVolume(AVAX, volumeCap))
            .to.be.revertedWith(/AccessControl:/);
        debugLog("[PBS Test 21] DelayedTransfers access control checks verified");
    });

    it("Should not initialize delayedTransfers again after deployment", async function () {
        await expect(delayedTransfers.initialize(
            "0x0000000000000000000000000000000000000000"
        ))
            .to.be.revertedWith("Initializable: contract is already initialized");
        debugLog("[PBS Test 22] DelayedTransfers re-initialization guard verified");
    });

    it("Should set BridgeFees correctly", async () => {
        const { cChain } = f.getChains();

        const tokens = [ALOT, AVAX];
        const fee1 = Utils.toWei('1');
        const fee2 = Utils.toWei('0.1');
        const fees = [fee1, fee2];

        await expect(portfolioBridgeSub.connect(trader1).setBridgeFees(cChain.chainListOrgId, tokens, fees))
            .to.be.revertedWith(/AccessControl:/);

        await portfolioBridgeSub.grantRole(await portfolioBridgeSub.BRIDGE_ADMIN_ROLE(), owner.address);

        await expect(portfolioBridgeSub.setBridgeFees(cChain.chainListOrgId, tokens, [fee1]))
            .to.be.revertedWithCustomError(portfolioBridgeSub, "ArrayLengthMismatch");
        // success for owner
        await portfolioBridgeSub.setBridgeFees(cChain.chainListOrgId, tokens, fees);

        // need to deposit for inventory to be initialised and withdrawal fee to be set
        await f.depositNative(portfolioMain, trader1, "0.5");
        const calculatedFee = await portfolioBridgeSub.getBridgeFee(0, cChain.chainListOrgId, AVAX, 0, owner.address, Utils.emptyOptions());
        expect(calculatedFee).to.be.equal(fee2);
        debugLog("[PBS Test 23] setBridgeFees -> expected:", fee2.toString(), "calculatedFee:", calculatedFee.toString());
    });

    it("Should set BridgeFees correctly with bridge multipler", async () => {
        const { cChain } = f.getChains();

        const tokens = [ALOT, AVAX];
        const fee1 = Utils.toWei('1');
        const fee2 = Utils.toWei('0.1');
        const fees = [fee1, fee2];

        await expect(portfolioBridgeSub.connect(trader1).setBridgeFees(cChain.chainListOrgId, tokens, fees))
            .to.be.revertedWith(/AccessControl:/);

        await portfolioBridgeSub.grantRole(await portfolioBridgeSub.BRIDGE_ADMIN_ROLE(), owner.address);

        await expect(portfolioBridgeSub.setBridgeFees(cChain.chainListOrgId, tokens, [fee1]))
            .to.be.revertedWithCustomError(portfolioBridgeSub, "ArrayLengthMismatch");
        // success for owner
        await portfolioBridgeSub.setBridgeFees(cChain.chainListOrgId, tokens, fees);

        await portfolioBridgeSub.setBridgeFeeMultipler(0, 5000);

        // need to deposit for inventory to be initialised and withdrawal fee to be set
        await f.depositNative(portfolioMain, trader1, "0.5");
        const discountedFee = await portfolioBridgeSub.getBridgeFee(0, cChain.chainListOrgId, AVAX, 0, owner.address, Utils.emptyOptions());
        expect(discountedFee).to.be.equal(fee2.div(2));
        debugLog("[PBS Test 24] Bridge fee with 5000 multiplier -> base:", fee2.toString(), "discounted:", discountedFee.toString());
    });

    // TESTING DEPOSIT
    it("Should deposit if it is under the threshold", async () => {
        const { owner } = await f.getAccounts();
        await f.setBridgeSubSettings(
            delayedTransfers,
            {
                delayPeriod,
                epochLength,
                token: AVAX,
                delayThreshold: delayThreshold.toString(),
                epochVolumeCap: volumeCap.toString()
            }
        );

        await f.depositNative(portfolioMain, owner, "0.49");
        const avail = (await portfolioSub.getBalance(owner.address, AVAX)).available;
        expect(avail.toString()).to.equal(ethers.utils.parseEther("0.49").toString());
        debugLog("[PBS Test 25] Deposit under threshold -> available:", avail.toString());
    });

    it("Should fail setting Inventory Manager for non-admin", async () => {
        await expect(portfolioBridgeSub.connect(trader1).setInventoryManager(inventoryManager.address)).to.be.revertedWith(/AccessControl:/);
        debugLog("[PBS Test 26] setInventoryManager non-admin guard verified");
    });

    it("Should fail setting bridge fee multipler for non-admin", async () => {
        await expect(portfolioBridgeSub.connect(trader1).setBridgeFeeMultipler(0, 100)).to.be.revertedWith(/AccessControl:/);
        debugLog("[PBS Test 27] setBridgeFeeMultipler non-admin guard verified");
    });

    it("Should fail setting bridge fee multipler for multiplier > TENK", async () => {
        await expect(portfolioBridgeSub.setBridgeFeeMultipler(0, 10001))
            .to.be.revertedWithCustomError(portfolioBridgeSub, "InvalidMultiplier");
        debugLog("[PBS Test 28] setBridgeFeeMultipler > 10000 InvalidMultiplier guard verified");
    });

    it("Should use addDelayedTransfer correctly", async () => {
        const { owner, trader1 } = await f.getAccounts();
        const { cChain } = f.getChains();

        const bridge = 0;            // BridgeProvider = 0 = LZ

        const nonce = 0;
        const transaction = 0;       // transaction = 0 = WITHDRAW, 1 = DEPOSIT [main --> sub]
        const trader = trader1.address;
        const symbol = Utils.fromUtf8("AVAX");
        const symbolId = Utils.fromUtf8("AVAX" + cChain.chainListOrgId);
        const quantity = Utils.toWei("5");
        const timestamp = BigNumber.from(await f.latestTime());

        const delayThreshold = Utils.toWei("1");

        const xfer: any = {
            nonce,
            transaction,
            trader: Utils.addressToBytes32(trader),
            symbol,
            quantity,
            timestamp,
            customdata: Utils.emptyCustomData()
        };

        await expect(portfolioBridgeSub.sendXChainMessage(defaultDestinationChainId, bridge, xfer, trader)).to.be.revertedWith(/AccessControl:/);

        await portfolioBridgeSub.grantRole(await portfolioBridgeSub.BRIDGE_USER_ROLE(), owner.address);

        // fail when paused
        await portfolioBridgeSub.pause();
        await expect(portfolioBridgeSub.sendXChainMessage(defaultDestinationChainId, bridge, xfer, trader)).to.be.revertedWith("Pausable: paused");
        await portfolioBridgeSub.unpause();

        // start with 0 inventory
        expect(await inventoryManager.get(symbol, symbolId)).to.be.equal(0);

        // revert for CCTRADE
        xfer.transaction = 11; // CCTRADE
        await expect(portfolioBridgeSub.sendXChainMessage(defaultDestinationChainId, bridge, xfer, trader))
            .to.be.revertedWithCustomError(portfolioBridgeSub, "CrossChainTradeNotSupported");
        // still 0
        expect(await inventoryManager.get(symbol, symbolId)).to.be.equal(0);

        xfer.transaction = 0;
        // set the delay transfer threshold
        await expect(delayedTransfers.setDelayThresholds(
            [AVAX],
            [delayThreshold.toString()]
        ))
            .to.emit(delayedTransfers, "DelayThresholdUpdated")
            .withArgs(
                AVAX,
                delayThreshold.toString()
            );

        xfer.nonce = 1;
        // quantity 5 > delayThreshold 1 so it will create a delayedTransfer
        const tx = await portfolioBridgeSub.sendXChainMessage(defaultDestinationChainId, bridge, xfer, trader);
        const receipt = await tx.wait();

        expect(await inventoryManager.get(symbol, symbolId)).to.be.equal(0);

        const log = receipt.logs[0];
        const data = ethers.utils.defaultAbiCoder.decode(
            ['string', 'bytes32'],
            log.data
        );
        const delayedTransfer = await delayedTransfers.delayedTransfers(data[1]);
        expect(delayedTransfer.trader).to.equal(Utils.addressToBytes32(trader));
        expect(delayedTransfer.symbol).to.equal(symbol);
        expect(delayedTransfer.quantity.toString()).to.equal(quantity);
        expect(BigNumber.from(delayedTransfer.customdata).eq(defaultDestinationChainId));
        debugLog("[PBS Test 29.1] DelayedTransfer queued -> id:", data[1], "qty:", delayedTransfer.quantity.toString());

        // same message sent again will trigger the require for the same id
        await expect(portfolioBridgeSub.sendXChainMessage(defaultDestinationChainId, bridge, xfer, trader)).to.be.revertedWith("PB-DTAE-01");

        // no delayed transfers
        await expect(delayedTransfers.setDelayThresholds(
            [AVAX],
            ['0']
        ))
            .to.emit(delayedTransfers, "DelayThresholdUpdated")
            .withArgs(
                AVAX,
                '0'
            );

        xfer.nonce = 2;
        xfer.timestamp = BigNumber.from(await f.latestTime());

        // No inventory for the c-chain. We didn't make any deposit
        await expect(portfolioBridgeSub.sendXChainMessage(defaultDestinationChainId, bridge, xfer, trader)).to.be.revertedWith("IM-INVT-01");

        await f.depositNative(portfolioMain, trader1, "20");
        debugLog("[PBS Test 29.2] Inventory after 20 AVAX deposit:", (await inventoryManager.get(symbol, symbolId)).toString());

        await portfolioBridgeSub.refundNative();
        // not enough funds to pay the bridge fee
        await expect(portfolioBridgeSub.sendXChainMessage(defaultDestinationChainId, bridge, xfer, trader))
            .to.be.revertedWithCustomError(portfolioBridgeSub, "InsufficientBalance");
        await owner.sendTransaction({
            to: portfolioBridgeSub.address,
            value: ethers.utils.parseEther("100"),
        });

        // Execute the delayed transfers and check the inventory ids
        await portfolioBridgeSub.grantRole(await portfolioBridgeSub.BRIDGE_ADMIN_ROLE(), owner.address);
        await portfolioBridgeSub.executeDelayedTransfer(data[1]);

        // Deposit 20, delayed transfer withdrawal 5 => 15
        const finalInv = await inventoryManager.get(symbol, symbolId);
        expect(finalInv).to.be.equal(Utils.toWei((20 - 5).toString()));
        debugLog("[PBS Test 29.3] Final inventory after 5 AVAX delayed withdrawal:", finalInv.toString());
    });

    it("Should use executeDelayedTransfer correctly - withdraw", async () => {
        const { admin } = await f.getAccounts();

        await f.setBridgeSubSettings(
            delayedTransfers,
            {
                delayPeriod,
                epochLength,
                token: AVAX,
                delayThreshold: delayThreshold.toString(),
                epochVolumeCap: volumeCap.toString()
            }
        );

        // Deposit
        await f.depositNative(portfolioMain, admin, "0.3");
        await f.depositNative(portfolioMain, admin, "0.3");

        await portfolioBridgeSub.grantRole(await portfolioBridgeSub.BRIDGE_ADMIN_ROLE(), admin.address);
        // quantity 0.51 > delayThreshold 0.50 so it will create a delayedTransfer
        let tx = await f.withdrawToken(portfolioSub, admin, AVAX, 18, "0.51");
        let receipt: any = await tx.wait();

        const log = receipt.logs[1];
        const data = ethers.utils.defaultAbiCoder.decode(
            ['string', 'bytes32'],
            log.data
        );

        await ethers.provider.send("evm_increaseTime", [delayPeriod]);
        await ethers.provider.send("evm_mine", []);

        // execute delayed withdraw transaction after delayedPeriod
        tx = await portfolioBridgeSub.connect(admin).executeDelayedTransfer(data[1]);
        receipt = await tx.wait();
        expect(receipt.events[1].args.xfer.nonce).to.be.equal(1);       // nonce is 1
        expect(receipt.events[1].args.xfer.transaction).to.be.equal(0); // withdraw
        expect(receipt.events[1].args.xfer.trader).to.be.equal(Utils.addressToBytes32(admin.address));
        expect(receipt.events[1].args.xfer.symbol).to.be.equal(AVAX);
        expect(receipt.events[1].args.xfer.quantity).to.be.equal(ethers.utils.parseEther("0.51"));
        debugLog("[PBS Test 30] Executed delayed transfer -> nonce:", receipt.events[1].args.xfer.nonce.toString(), "qty:", receipt.events[1].args.xfer.quantity.toString());
    });

    it("Should use executeDelayedTransfer correctly - withdraw, checking userPaysFee", async () => {
        const { admin } = await f.getAccounts();

        await f.setBridgeSubSettings(
            delayedTransfers,
            {
                delayPeriod,
                epochLength,
                token: AVAX,
                delayThreshold: delayThreshold.toString(),
                epochVolumeCap: volumeCap.toString()
            }
        );

        // Deposit
        await f.depositNative(portfolioMain, admin, "0.3");
        await f.depositNative(portfolioMain, admin, "0.3");

        await portfolioBridgeSub.grantRole(await portfolioBridgeSub.BRIDGE_ADMIN_ROLE(), admin.address);

        // quantity 0.51 > delayThreshold 0.50 so it will create a delayedTransfer
        let tx = await f.withdrawToken(portfolioSub, admin, AVAX, 18, "0.51", 0);
        let receipt: any = await tx.wait();

        const log = receipt.logs[1];
        const data = ethers.utils.defaultAbiCoder.decode(
            ['string', 'bytes32'],
            log.data
        );

        await ethers.provider.send("evm_increaseTime", [delayPeriod]);
        await ethers.provider.send("evm_mine", []);

        const defaultBridgeAppMock = await new DefaultBridgeAppMock__factory(owner).deploy();
        await defaultBridgeAppMock.setPortfolioBridge(portfolioBridgeSub.address);
        await portfolioBridgeSub.enableBridgeProvider(1, defaultBridgeAppMock.address);
        await portfolioBridgeSub.setTrustedRemoteAddress(1, f.getChains().cChain.chainListOrgId, ethers.constants.HashZero, Utils.addressToBytes32(defaultBridgeAppMock.address), false);
        await portfolioBridgeSub.setDefaultBridgeProvider(1);

        // execute delayed withdraw transaction after delayedPeriod
        tx = await portfolioBridgeSub.connect(admin).executeDelayedTransfer(data[1]);
        receipt = await tx.wait();

        const refundFeeAddr = ethers.utils.defaultAbiCoder.decode(
            ['address'],
            receipt.events[1].data
        );

        expect(refundFeeAddr[0]).to.be.equal(portfolioBridgeSub.address);
        expect(receipt.events[2].args.xfer.nonce).to.be.equal(1);       // nonce is 1
        expect(receipt.events[2].args.xfer.transaction).to.be.equal(0); // withdraw
        expect(receipt.events[2].args.xfer.trader).to.be.equal(Utils.addressToBytes32(admin.address));
        expect(receipt.events[2].args.xfer.symbol).to.be.equal(AVAX);
        expect(receipt.events[2].args.xfer.quantity).to.be.equal(ethers.utils.parseEther("0.51"));
        debugLog("[PBS Test 31] Executed delayed transfer userPaysFee=false -> refundAddr:", refundFeeAddr[0], "qty:", receipt.events[2].args.xfer.quantity.toString());
    });

    it("Should not execute delayed transfer if it is still locked- withdraw", async () => {
        const { admin } = await f.getAccounts();
        await f.setBridgeSubSettings(
            delayedTransfers,
            {
                delayPeriod,
                epochLength,
                token: AVAX,
                delayThreshold: delayThreshold.toString(),
                epochVolumeCap: volumeCap.toString()
            }
        );

        await f.depositNative(portfolioMain, admin, "10");

        const tx = await f.withdrawToken(portfolioSub, admin, AVAX, 18, "0.51");
        const receipt = await tx.wait();
        const log = receipt.logs[1];
        const data = ethers.utils.defaultAbiCoder.decode(
            ['string', 'bytes32'],
            log.data
        );

        await portfolioBridgeSub.grantRole(await portfolioBridgeSub.BRIDGE_ADMIN_ROLE(), admin.address);
        await expect(portfolioBridgeSub.connect(admin).executeDelayedTransfer(data[1]))
            .to.be.revertedWith("PB-DTSL-01");
        debugLog("[PBS Test 32] Still-locked delayed transfer guard verified -> id:", data[1]);
    });

    it("Should not execute delayed transfer if it is not exists", async () => {
        const { admin } = await f.getAccounts();
        await f.setBridgeSubSettings(
            delayedTransfers,
            {
                delayPeriod,
                epochLength,
                token: AVAX,
                delayThreshold: delayThreshold.toString(),
                epochVolumeCap: volumeCap.toString()
            }
        );

        const tx = await f.depositNative(portfolioMain, admin, "0.52");
        await tx.wait();
        await portfolioBridgeSub.grantRole(await portfolioBridgeSub.BRIDGE_ADMIN_ROLE(), admin.address);
        await expect(portfolioBridgeSub.connect(admin).executeDelayedTransfer("0xa9a1e33ecab66560f25b7949284c89fd2822970274baacb97111af500098e038"))
            .to.be.revertedWith("PB-DTNE-01");
        debugLog("[PBS Test 33] Non-existent delayed transfer guard verified");
    });

    it("Should not execute delayed transfer if caller is not owner", async () => {
        const { owner, trader1 } = await f.getAccounts();
        await f.setBridgeSubSettings(
            delayedTransfers,
            {
                delayPeriod,
                epochLength,
                token: AVAX,
                delayThreshold: delayThreshold.toString(),
                epochVolumeCap: volumeCap.toString()
            }
        );

        await f.depositNative(portfolioMain, owner, "10");
        const tx = await f.withdrawToken(portfolioSub, owner, AVAX, 18, "0.51");

        const receipt = await tx.wait();
        const log = receipt.logs[1];
        const data = ethers.utils.defaultAbiCoder.decode(
            ['string', 'bytes32'],
            log.data
        );

        await expect(portfolioBridgeSub.connect(trader1).executeDelayedTransfer(data[1]))
            .to.be.revertedWith(/AccessControl:/);
        debugLog("[PBS Test 34] executeDelayedTransfer unauthorized caller guard verified");
    });

    // TESTING WITHDRAW
    it("Should revert in one time because of volume cap", async () => {
        const { owner } = await f.getAccounts();
        await f.setBridgeSubSettings(
            delayedTransfers,
            {
                delayPeriod,
                epochLength,
                token: AVAX,
                delayThreshold: delayThreshold.toString(),
                epochVolumeCap: volumeCap.toString()
            }
        );

        await f.depositNative(portfolioMain, owner, "0.34");
        await f.depositNative(portfolioMain, owner, "0.34");
        await f.depositNative(portfolioMain, owner, "0.34");

        const total = (await portfolioSub.getBalance(owner.address, AVAX)).total;
        expect(total.toString()).to.equal(ethers.utils.parseEther("1.02").toString());

        await expect(f.withdrawToken(portfolioSub, owner, AVAX, 18, "1.02"))
            .to.be.revertedWith("PB-VCAP-01");
        debugLog("[PBS Test 35] Single-withdraw volume cap guard verified -> total:", total.toString(), "cap:", volumeCap.toString());
    });

    it("Should revert in sequential withdrawals because of volume cap", async () => {
        const { owner } = await f.getAccounts();
        await f.setBridgeSubSettings(
            delayedTransfers,
            {
                delayPeriod,
                epochLength,
                token: AVAX,
                delayThreshold: delayThreshold.toString(),
                epochVolumeCap: volumeCap.toString()
            }
        );

        await f.depositNative(portfolioMain, owner, "0.34");
        await f.depositNative(portfolioMain, owner, "0.34");
        await f.depositNative(portfolioMain, owner, "0.34");

        expect((await portfolioSub.getBalance(owner.address, AVAX)).total.toString()).to.equal(ethers.utils.parseEther("1.02").toString());

        await expect(f.withdrawToken(portfolioSub, owner, AVAX, 18, "0.34"))
            .to.emit(portfolioMain, "PortfolioUpdated");

        await expect(f.withdrawToken(portfolioSub, owner, AVAX, 18, "0.34"))
            .to.emit(portfolioMain, "PortfolioUpdated");

        await expect(f.withdrawToken(portfolioSub, owner, AVAX, 18, "0.34"))
            .to.be.revertedWith("PB-VCAP-01");
        debugLog("[PBS Test 36] Sequential withdraw volume cap verified -> epochVolumes:", (await delayedTransfers.epochVolumes(AVAX)).toString());
    });

    it("Should not revert in sequential withdrawals if enough time is passed", async () => {
        const { owner } = await f.getAccounts();
        await f.setBridgeSubSettings(
            delayedTransfers,
            {
                delayPeriod,
                epochLength,
                token: AVAX,
                delayThreshold: delayThreshold.toString(),
                epochVolumeCap: volumeCap.toString()
            }
        );

        await f.depositNative(portfolioMain, owner, "0.34");
        await f.depositNative(portfolioMain, owner, "0.34");
        await f.depositNative(portfolioMain, owner, "0.34");

        expect((await portfolioSub.getBalance(owner.address, AVAX)).total.toString()).to.equal(ethers.utils.parseEther("1.02").toString());

        await expect(f.withdrawToken(portfolioSub, owner, AVAX, 18, "0.34"))
            .to.emit(portfolioMain, "PortfolioUpdated");

        await expect(f.withdrawToken(portfolioSub, owner, AVAX, 18, "0.34"))
            .to.emit(portfolioMain, "PortfolioUpdated");

        await ethers.provider.send("evm_increaseTime", [epochLength]);
        await ethers.provider.send("evm_mine", []);

        await expect(f.withdrawToken(portfolioSub, owner, AVAX, 18, "0.30"))
            .to.emit(portfolioMain, "PortfolioUpdated");

        const epochVol = await delayedTransfers.epochVolumes(AVAX);
        expect(epochVol).to.equal(ethers.utils.parseEther("0.30").toString());
        debugLog("[PBS Test 37] New epoch volume after epochLength:", epochVol.toString());
    });

    it("Should not revert if there is no cap or length", async () => {
        const { owner } = await f.getAccounts();
        await f.setBridgeSubSettings(
            delayedTransfers,
            {
                delayPeriod,
                epochLength: 0,
                token: AVAX,
                delayThreshold: delayThreshold.toString(),
                epochVolumeCap: volumeCap.toString()
            }
        );
        expect((await delayedTransfers.epochLength()).toString()).to.equal("0");

        await f.depositNative(portfolioMain, owner, "0.34");
        await f.depositNative(portfolioMain, owner, "0.34");
        await f.depositNative(portfolioMain, owner, "0.34");

        expect((await portfolioSub.getBalance(owner.address, AVAX)).total.toString()).to.equal(ethers.utils.parseEther("1.02").toString());

        await expect(f.withdrawToken(portfolioSub, owner, AVAX, 18, "0.34")).to.emit(portfolioMain, "PortfolioUpdated");
        await expect(f.withdrawToken(portfolioSub, owner, AVAX, 18, "0.34")).to.emit(portfolioMain, "PortfolioUpdated");
        await expect(f.withdrawToken(portfolioSub, owner, AVAX, 18, "0.34")).to.emit(portfolioMain, "PortfolioUpdated");

        expect((await portfolioSub.getBalance(owner.address, AVAX)).total.toString()).to.equal(ethers.utils.parseEther("0").toString());
        debugLog("[PBS Test 38.1] Remaining balance with epochLength=0:", (await portfolioSub.getBalance(owner.address, AVAX)).total.toString());

        // ============================================================

        await f.depositNative(portfolioMain, owner, "0.34");
        await f.depositNative(portfolioMain, owner, "0.34");
        await f.depositNative(portfolioMain, owner, "0.34");

        await f.setBridgeSubSettings(
            delayedTransfers,
            {
                delayPeriod,
                epochLength,
                token: AVAX,
                delayThreshold: delayThreshold.toString(),
                epochVolumeCap: 0 // 0 volume cap for AVAX
            }
        );
        expect((await delayedTransfers.epochVolumeCaps(AVAX)).toString()).to.equal("0");

        expect((await portfolioSub.getBalance(owner.address, AVAX)).total.toString()).to.equal(ethers.utils.parseEther("1.02").toString());

        await expect(f.withdrawToken(portfolioSub, owner, AVAX, 18, "0.34")).to.emit(portfolioMain, "PortfolioUpdated");
        await expect(f.withdrawToken(portfolioSub, owner, AVAX, 18, "0.34")).to.emit(portfolioMain, "PortfolioUpdated");
        await expect(f.withdrawToken(portfolioSub, owner, AVAX, 18, "0.34")).to.emit(portfolioMain, "PortfolioUpdated");

        const finalTotal = (await portfolioSub.getBalance(owner.address, AVAX)).total;
        expect(finalTotal.toString()).to.equal(ethers.utils.parseEther("0").toString());
        debugLog("[PBS Test 38.2] Remaining balance with epochVolumeCap=0:", finalTotal.toString());
    });

    it("Should withdraw if it is under the threshold", async () => {
        const { owner } = await f.getAccounts();
        await f.setBridgeSubSettings(
            delayedTransfers,
            {
                delayPeriod,
                epochLength,
                token: AVAX,
                delayThreshold: delayThreshold.toString(),
                epochVolumeCap: volumeCap.toString()
            }
        );

        await f.depositNative(portfolioMain, owner, "0.34");
        expect((await portfolioSub.getBalance(owner.address, AVAX)).total.toString()).to.equal(ethers.utils.parseEther("0.34").toString());

        await expect(f.withdrawToken(portfolioSub, owner, AVAX, 18, "0.34"))
            .to.emit(portfolioMain, "PortfolioUpdated");
        debugLog("[PBS Test 39] Immediate withdrawal under threshold verified -> remaining:", (await portfolioSub.getBalance(owner.address, AVAX)).total.toString());
    });

    it("Should added to delayed transfer if it is above the threshold - withdraw", async () => {
        const { owner } = await f.getAccounts();
        await f.setBridgeSubSettings(
            delayedTransfers,
            {
                delayPeriod,
                epochLength,
                token: AVAX,
                delayThreshold: delayThreshold.toString(),
                epochVolumeCap: volumeCap.toString()
            }
        );

        await f.depositNative(portfolioMain, owner, "0.34");
        await f.depositNative(portfolioMain, owner, "0.34");

        expect((await portfolioSub.getBalance(owner.address, AVAX)).total.toString()).to.equal(ethers.utils.parseEther("0.68").toString());

        const tx = await f.withdrawToken(portfolioSub, owner, AVAX, 18, "0.68");
        const receipt = await tx.wait();
        const log = receipt.logs[1];
        const data = ethers.utils.defaultAbiCoder.decode(
            ['string', 'bytes32'],
            log.data
        );

        const delayedTransfer = await delayedTransfers.delayedTransfers(data[1]);
        expect(delayedTransfer.trader).to.equal(Utils.addressToBytes32(owner.address));
        expect(delayedTransfer.symbol).to.equal(AVAX);
        expect(delayedTransfer.quantity.toString()).to.equal(ethers.utils.parseEther("0.68").toString());
        expect(BigNumber.from(delayedTransfer.customdata).eq(defaultDestinationChainId));
        debugLog("[PBS Test 40] Above-threshold withdrawal queued -> id:", data[1], "qty:", delayedTransfer.quantity.toString());
    });

    it("Should execute delayed transfer - withdraw", async () => {
        const { admin, trader1 } = await f.getAccounts();
        await f.setBridgeSubSettings(
            delayedTransfers,
            {
                delayPeriod,
                epochLength,
                token: AVAX,
                delayThreshold: delayThreshold.toString(),
                epochVolumeCap: volumeCap.toString()
            }
        );
        const mainnetBeforeBalance = await trader1.getBalance();

        let tx: any = await f.depositNative(portfolioMain, trader1, "0.34");
        let receipt = await tx.wait();
        const gasUsed1 = (receipt.gasUsed).mul(receipt.effectiveGasPrice);

        tx = await f.depositNative(portfolioMain, trader1, "0.34");
        receipt = await tx.wait();
        const gasUsed2 = (receipt.gasUsed).mul(receipt.effectiveGasPrice);

        expect((await portfolioSub.getBalance(trader1.address, AVAX)).total.toString()).to.equal(ethers.utils.parseEther("0.68").toString());

        tx = await f.withdrawToken(portfolioSub, trader1, AVAX, 18, "0.68");
        receipt = await tx.wait();
        const gasUsed3 = (receipt.gasUsed).mul(receipt.effectiveGasPrice);

        const log = receipt.logs[1];
        const data = ethers.utils.defaultAbiCoder.decode(
            ['string', 'bytes32'],
            log.data
        );
        await ethers.provider.send("evm_increaseTime", [delayPeriod]);
        await ethers.provider.send("evm_mine", []);
        await portfolioBridgeSub.grantRole(await portfolioBridgeSub.BRIDGE_ADMIN_ROLE(), admin.address);
        await expect(portfolioBridgeSub.connect(admin).executeDelayedTransfer(data[1]))
            .to.emit(delayedTransfers, "DelayedTransfer")
            .to.emit(portfolioMain, "PortfolioUpdated")
            .withArgs(0, trader1.address, AVAX, ethers.utils.parseEther("0.68"), 0, 0, 0, trader1.address);

        expect((await delayedTransfers.delayedTransfers(data[1])).trader).to.equal(ethers.constants.HashZero);

        const mainnetAfterBalance = await trader1.getBalance();
        const totalGas = gasUsed1.add(gasUsed2).add(gasUsed3);
        expect(mainnetBeforeBalance.sub(totalGas)).to.equal(mainnetAfterBalance.toString());
        debugLog("[PBS Test 41] Executed delayed transfer -> before:", mainnetBeforeBalance.toString(), "after:", mainnetAfterBalance.toString(), "totalGas:", totalGas.toString());
    });

    it("Should not accept via fallback()", async function () {
        const { trader1, owner } = await f.getAccounts();
        const ABI = ["function NOT_EXISTING_FUNCTION(address,uint256)"];
        const iface = new ethers.utils.Interface(ABI);
        const calldata = iface.encodeFunctionData("NOT_EXISTING_FUNCTION", [trader1.address, Utils.toWei('100')]);
        await expect(owner.sendTransaction({ to: portfolioBridgeSub.address, data: calldata }))
            .to.be.revertedWithCustomError(portfolioBridgeSub, "UnknownFunction");
        await expect(owner.sendTransaction({ to: portfolioBridgeSub.address, data: calldata, value: Utils.toWei('1') }))
            .to.be.revertedWithCustomError(portfolioBridgeSub, "UnknownFunction");
        debugLog("[PBS Test 42] UnknownFunction fallback guard verified");
    });

    it("Should fail to get bridge fee to token that does not exist", async function () {
        await expect(portfolioBridgeSub.getBridgeFee(0, 0, ALOT, 0, owner.address, Utils.emptyOptions()))
            .to.be.revertedWithCustomError(portfolioBridgeSub, "TokenNotSupported");
        debugLog("[PBS Test 43] getBridgeFee TokenNotSupported guard verified");
    });

    it("Should fail to process payload for token that does not exist", async function () {
        const { cChain } = f.getChains();

        const invalidSymbol = Utils.fromUtf8("AVAXCC");
        const payload = Utils.generatePayload(0, 1, 0, Utils.addressToBytes32(trader1.address), invalidSymbol, Utils.toWei("0.5"), await f.latestTime(), Utils.emptyCustomData());

        await portfolioBridgeSub.grantRole(await portfolioBridgeSub.BRIDGE_USER_ROLE(), owner.address);
        await portfolioBridgeSub.pause();
        await portfolioBridgeSub.enableBridgeProvider(0, owner.address);
        await portfolioBridgeSub.unpause();

        await expect(portfolioBridgeSub.processPayload(0, cChain.chainListOrgId, payload))
            .to.be.revertedWithCustomError(portfolioBridgeSub, "TokenNotSupported");
        debugLog("[PBS Test 44] processPayload TokenNotSupported guard verified");
    });

    it("Should fail to process payload for xfer type that is not supported", async function () {
        const { cChain } = f.getChains();

        const payload = Utils.generatePayload(1, 1, 0, Utils.addressToBytes32(trader1.address), Utils.fromUtf8("AVAX"), Utils.toWei("0.5"), await f.latestTime(), Utils.emptyCustomData());

        await portfolioBridgeSub.grantRole(await portfolioBridgeSub.BRIDGE_USER_ROLE(), owner.address);
        await portfolioBridgeSub.pause();
        await portfolioBridgeSub.enableBridgeProvider(0, owner.address);
        await portfolioBridgeSub.unpause();

        await expect(portfolioBridgeSub.processPayload(0, cChain.chainListOrgId, payload))
            .to.be.revertedWithCustomError(portfolioBridgeSub, "InvalidMessageType");
        debugLog("[PBS Test 45] processPayload InvalidMessageType guard verified");
    });

    it("Should fail to send message for token that does not exist", async function () {
        const { cChain } = f.getChains();

        const invalidSymbol = Utils.fromUtf8("AVAXCC");

        await portfolioBridgeSub.grantRole(await portfolioBridgeSub.BRIDGE_USER_ROLE(), owner.address);

        const xfer = {
            nonce: 0,
            transaction: 1,
            trader: Utils.addressToBytes32(owner.address),
            symbol: invalidSymbol,
            quantity: ethers.utils.parseEther("0.5"),
            timestamp: BigNumber.from(await f.latestTime()),
            customdata: Utils.emptyCustomData()
        };

        await expect(portfolioBridgeSub.sendXChainMessage(cChain.chainListOrgId, 0, xfer, owner.address))
            .to.be.revertedWithCustomError(portfolioBridgeSub, "TokenNotSupported");
        debugLog("[PBS Test 46] sendXChainMessage TokenNotSupported guard verified");
    });

    it("Should fail to set max bridge fee cap", async function () {
        await expect(portfolioBridgeSub.connect(trader1).setMaxBridgeFeeCaps(0, [], [])).to.be.revertedWith(/AccessControl:/);
        await expect(portfolioBridgeSub.setMaxBridgeFeeCaps(0, [], [10]))
            .to.be.revertedWithCustomError(portfolioBridgeSub, "ArrayLengthMismatch");
        debugLog("[PBS Test 47] setMaxBridgeFeeCaps ArrayLengthMismatch guard verified");
    });

    it("Should successfully set max bridge fee cap", async function () {
        const { cChain } = f.getChains();

        const avax = Utils.fromUtf8("AVAX");

        await expect(portfolioBridgeSub.setMaxBridgeFeeCaps(cChain.chainListOrgId, [avax], [50]))
            .to.emit(portfolioBridgeSub, "MaxBridgeFeeCapUpdated")
            .withArgs(cChain.chainListOrgId, [avax], [50]);
        debugLog("[PBS Test 48] MaxBridgeFeeCapUpdated emitted -> chainId:", cChain.chainListOrgId, "cap:", 50);
    });
});
