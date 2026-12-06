/**
 * The test runner for Dexalot Portfolio Bridge Main
 */

import Utils from "./utils";

import { SignerWithAddress } from "@nomiclabs/hardhat-ethers/signers";

import {
    PortfolioBridgeMain,
    PortfolioBridgeSub,
    PortfolioMain,
    MainnetRFQ,
    LzV2App,
} from "../typechain-types";

import * as f from "./MakeTestSuite";

import { expect } from "chai";
import { ethers } from "hardhat";
import { BigNumber, constants } from "ethers";

const DEBUG = false;
const debugLog = (...args: any[]) => {
    if (DEBUG) console.log(...args);
};

describe("Portfolio Bridge Main", () => {
    const nonSupportedBridge = 3;
    let portfolioMain: PortfolioMain;
    let lzAppMain: LzV2App;
    let lzAppSub: LzV2App;
    let portfolioBridgeMain: PortfolioBridgeMain;
    let portfolioBridgeSub: PortfolioBridgeSub;
    let mainnetRFQAvax: MainnetRFQ;

    let owner: SignerWithAddress;
    let admin: SignerWithAddress;
    let auctionAdmin: SignerWithAddress;
    let trader1: SignerWithAddress;
    let trader2: SignerWithAddress;

    const AVAX: string = Utils.fromUtf8("AVAX");
    const ALOT: string = Utils.fromUtf8("ALOT");

    before(async function () {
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
        const portfolioContracts = await f.deployCompleteAvaxPortfolio();
        if (DEBUG) {
            await f.printTokens([portfolioContracts.portfolioMain], portfolioContracts.portfolioSub, portfolioContracts.portfolioBridgeSub);
        }
    });

    beforeEach(async function () {
        const portfolioContracts = await f.deployCompleteAvaxPortfolio();
        portfolioMain = portfolioContracts.portfolioMain;
        portfolioBridgeMain = portfolioContracts.portfolioBridgeMainnet;
        portfolioBridgeSub = portfolioContracts.portfolioBridgeSub;
        lzAppMain = portfolioContracts.lzAppMainnet;
        lzAppSub = portfolioContracts.lzAppSub;
        mainnetRFQAvax = portfolioContracts.mainnetRFQ;
    });

    it("Should not initialize again after deployment", async function () {
        await expect(portfolioBridgeMain.initialize(0, lzAppMain.address, owner.address))
            .to.be.revertedWith("Initializable: contract is already initialized");
        debugLog("[PBM Test 1] Re-initialization guard verified");
    });

    it("Should get portfolio address correctly", async () => {
        const prtfAddr = await portfolioBridgeMain.getPortfolio();
        expect(prtfAddr).to.equal(portfolioMain.address);
        debugLog("[PBM Test 2] Portfolio address:", prtfAddr);
    });

    it("Should set & get default bridge provider correctly", async () => {
        await expect(portfolioBridgeMain.connect(trader1).setDefaultBridgeProvider(1)).to.be.revertedWith(/AccessControl:/);
        await expect(portfolioBridgeMain.setDefaultBridgeProvider(0))
            .to.be.revertedWithCustomError(portfolioBridgeMain, "DefaultBridgeCannotBeDisabled");
        await expect(portfolioBridgeMain.setDefaultBridgeProvider(1))
            .to.be.revertedWithCustomError(portfolioBridgeMain, "DefaultBridgeCannotBeDisabled");
        await expect(portfolioBridgeMain.setDefaultBridgeProvider(nonSupportedBridge)).to.be.reverted;
        debugLog("[PBM Test 3] Default bridge provider guards verified:", await portfolioBridgeMain.getDefaultBridgeProvider());
    });

    it("Should get the Bridge Fee correctly", async () => {
        const { dexalotSubnet } = f.getChains();
        await expect(portfolioBridgeMain.getBridgeFee(1, dexalotSubnet.chainListOrgId, AVAX, 0, owner.address, Utils.emptyOptions()))
            .to.be.revertedWithCustomError(portfolioBridgeMain, "BridgeNotEnabled");
        // Last parameter symbol is irrelevant
        const bridgeFee = await portfolioBridgeMain.getBridgeFee(0, dexalotSubnet.chainListOrgId, AVAX, 0, owner.address, Utils.emptyOptions());
        expect(bridgeFee.gt(0)).to.be.true;
        debugLog("[PBM Test 4] LZ bridge fee to subnet:", bridgeFee.toString());
    });

    it("Default Destination should be set to Subnet", async () => {
        const { dexalotSubnet } = f.getChains();
        expect(await portfolioBridgeMain.getDefaultDestinationChain()).to.be.equal(dexalotSubnet.chainListOrgId);

        await portfolioBridgeMain.enableBridgeProvider(1, lzAppMain.address);
        await portfolioBridgeMain.setDefaultBridgeProvider(1);
        expect(await portfolioBridgeMain.getDefaultBridgeProvider()).to.be.equal(1);
        debugLog("[PBM Test 5] Default destination:", dexalotSubnet.chainListOrgId, "new default bridge:", await portfolioBridgeMain.getDefaultBridgeProvider());
    });

    it("Should be able to set a different Default Destination", async () => {
        const { arbitrumChain } = f.getChains();

        const lzChainBytes = Utils.numberToBytes32(arbitrumChain.lzChainId);
        const lzAppBytes = Utils.addressToBytes32(lzAppSub.address);

        await expect(portfolioBridgeMain.connect(trader1).setTrustedRemoteAddress(0, arbitrumChain.chainListOrgId, lzChainBytes, lzAppBytes, false)).to.be.revertedWith(/AccessControl:/);

        await expect(portfolioBridgeMain.connect(trader1).setDefaultDestinationChain(arbitrumChain.chainListOrgId)).to.be.revertedWith(/AccessControl:/);

        await expect(portfolioBridgeMain.setDefaultDestinationChain(0))
            .to.be.revertedWithCustomError(portfolioBridgeMain, "InvalidDestinationChain");

        // Using portfolioBridgeSub as the address for testing only. It should be Arbitrum portfolioBridgeSub
        await portfolioBridgeMain.setTrustedRemoteAddress(0, arbitrumChain.chainListOrgId, lzChainBytes, lzAppBytes, false);

        await expect(portfolioBridgeMain.setDefaultDestinationChain(arbitrumChain.chainListOrgId))
            .to.emit(portfolioBridgeMain, "DefaultChainIdUpdated")
            .withArgs(arbitrumChain.chainListOrgId);
        debugLog("[PBM Test 6] Updated default destination chain:", (await portfolioBridgeMain.getDefaultDestinationChain()).toString());
    });

    it("Should get correct supported chain ids", async () => {
        const { dexalotSubnet } = f.getChains();

        let chainIds = await portfolioBridgeMain.getSupportedChainIds(0);
        expect(chainIds.length).to.be.equal(1);
        expect(chainIds[0]).to.be.equal(dexalotSubnet.chainListOrgId);

        chainIds = await portfolioBridgeMain.getSupportedChainIds(2);
        expect(chainIds.length).to.be.equal(1);
        expect(chainIds[0]).to.be.equal(0);
        debugLog("[PBM Test 7] Supported chain IDs verified");
    });

    it("Should pause and unpause", async () => {
        // fail for non-owner
        await expect(portfolioBridgeMain.connect(trader1).pause()).to.be.revertedWith(/AccessControl:/);

        await portfolioBridgeMain.grantRole(await portfolioBridgeMain.BRIDGE_USER_ROLE(), owner.address);
        // succeed for authorized user
        await portfolioBridgeMain.pause();
        expect(await portfolioBridgeMain.paused()).to.be.true;

        // fail for non-owner
        await expect(portfolioBridgeMain.connect(trader1).unpause()).to.be.revertedWith(/AccessControl:/);
        // succeed for authorized user
        await portfolioBridgeMain.unpause();
        expect(await portfolioBridgeMain.paused()).to.be.false;
        debugLog("[PBM Test 8] Pause/unpause verified");
    });

    it("Should enable and disable bridge", async () => {
        const { trader1 } = await f.getAccounts();

        // fail for non-owner
        await expect(portfolioBridgeMain.connect(trader1).enableBridgeProvider(0, lzAppMain.address)).to.be.revertedWith(/AccessControl:/);
        await expect(portfolioBridgeMain.connect(trader1).enableBridgeProvider(0, ethers.constants.AddressZero)).to.be.revertedWith(/AccessControl:/);
        // Can't disable default bridge
        await expect(portfolioBridgeMain.enableBridgeProvider(0, ethers.constants.AddressZero))
            .to.be.revertedWithCustomError(portfolioBridgeMain, "DefaultBridgeCannotBeDisabled");
        expect(await portfolioBridgeMain.isBridgeProviderEnabled(0)).to.be.true;

        const mockICMAddress = trader1.address;

        await portfolioBridgeMain.enableBridgeProvider(1, mockICMAddress);
        expect(await portfolioBridgeMain.isBridgeProviderEnabled(1)).to.be.true;
        await portfolioBridgeMain.setDefaultBridgeProvider(1);
        expect(await portfolioBridgeMain.getDefaultBridgeProvider()).to.be.equal(1);

        // remove lzAppMain
        expect(await portfolioBridgeMain.hasRole(await portfolioBridgeMain.BRIDGE_PROVIDER_ROLE(), lzAppMain.address)).to.be.true;
        await expect(portfolioBridgeMain.connect(trader1).removeBridgeProvider(0, lzAppMain.address)).to.be.revertedWith(/AccessControl:/);
        await expect(portfolioBridgeMain.removeBridgeProvider(0, lzAppMain.address))
            .to.be.revertedWithCustomError(portfolioBridgeMain, "BridgeProviderStillActive");

        await portfolioBridgeMain.enableBridgeProvider(0, ethers.constants.AddressZero);
        await expect(portfolioBridgeMain.removeBridgeProvider(0, lzAppMain.address)).to.not.be.reverted;
        expect(await portfolioBridgeMain.hasRole(await portfolioBridgeMain.BRIDGE_PROVIDER_ROLE(), lzAppMain.address)).to.be.false;
        debugLog("[PBM Test 9] Enable/disable/remove bridge provider verified");
    });

    it("Should return bridge status", async () => {
        expect(await portfolioBridgeMain.isBridgeProviderEnabled(0)).to.be.true;
        expect(await portfolioBridgeMain.isBridgeProviderEnabled(1)).to.be.false;
        debugLog("[PBM Test 10] Bridge status -> LZ: true, ICM: false");
    });

    it("Should revoke role", async () => {
        const { owner, admin, trader1 } = await f.getAccounts();
        await expect(portfolioBridgeMain.revokeRole(await portfolioBridgeMain.DEFAULT_ADMIN_ROLE(), owner.address))
            .to.be.revertedWithCustomError(portfolioBridgeMain, "CannotRemoveLastAdmin");
        await portfolioBridgeMain.grantRole(await portfolioBridgeMain.DEFAULT_ADMIN_ROLE(), admin.address);

        // fail for non-owner
        await expect(portfolioBridgeMain.connect(trader1).revokeRole(await portfolioBridgeMain.DEFAULT_ADMIN_ROLE(), admin.address))
            .to.be.revertedWith(/AccessControl:/);

        // succeed for admin
        await expect(portfolioBridgeMain.revokeRole(await portfolioBridgeMain.DEFAULT_ADMIN_ROLE(), admin.address))
            .to.emit(portfolioBridgeMain, "RoleUpdated")
            .withArgs("PORTFOLIOBRIDGE", "REMOVE-ROLE", await portfolioBridgeMain.DEFAULT_ADMIN_ROLE(), admin.address);

        await portfolioBridgeMain.revokeRole(await portfolioBridgeMain.BRIDGE_ADMIN_ROLE(), admin.address);
        debugLog("[PBM Test 11] Role revocation & CannotRemoveLastAdmin verified");
    });

    it("Should set portfolio", async () => {
        await portfolioBridgeMain.grantRole(await portfolioBridgeMain.DEFAULT_ADMIN_ROLE(), admin.address);

        // fail for non-owner
        await expect(portfolioBridgeMain.connect(trader1).setPortfolio(portfolioMain.address)).to.be.revertedWith(/AccessControl:/);

        // succeed owner
        await portfolioBridgeMain.setPortfolio(portfolioMain.address);
        expect(await portfolioBridgeMain.getPortfolio()).to.be.equal(portfolioMain.address);
        const { cChain } = f.getChains();
        const tokenDetails = await portfolioMain.getTokenDetailsById(Utils.fromUtf8("AVAX" + cChain.chainListOrgId));

        expect(tokenDetails.symbol).to.be.equal(Utils.fromUtf8("AVAX"));
        expect((await portfolioBridgeMain.getTokenList()).length).to.equal(1); // Only AVAX is added by default in PortfolioMain/PortfolioBridgeMain
        debugLog("[PBM Test 12] setPortfolio verified -> tokens:", (await portfolioBridgeMain.getTokenList()).map((t: string) => Utils.toUtf8(t)));
    });

    it("Should not revoke role if it is the only member or portfolio", async () => {
        await expect(portfolioBridgeMain.revokeRole(await portfolioBridgeMain.BRIDGE_USER_ROLE(), mainnetRFQAvax.address))
            .to.emit(portfolioBridgeMain, "RoleUpdated");
        await expect(portfolioBridgeMain.revokeRole(await portfolioBridgeMain.BRIDGE_USER_ROLE(), owner.address))
            .to.be.revertedWithCustomError(portfolioBridgeMain, "CannotRemoveLastBridgeUser");
        await portfolioBridgeMain.grantRole(await portfolioBridgeMain.BRIDGE_USER_ROLE(), owner.address);
        await expect(portfolioBridgeMain.revokeRole(await portfolioBridgeMain.BRIDGE_USER_ROLE(), owner.address))
            .to.emit(portfolioBridgeMain, "RoleUpdated")
            .withArgs("PORTFOLIOBRIDGE", "REMOVE-ROLE", await portfolioBridgeMain.BRIDGE_USER_ROLE(), owner.address);
        debugLog("[PBM Test 13] CannotRemoveLastBridgeUser guard verified");
    });

    it("Should set userPaysFee correctly", async () => {
        const { dexalotSubnet } = f.getChains();
        const defaultBridge = 0;
        // fail for non-owner
        await expect(portfolioBridgeMain.connect(trader1).setUserPaysFeeForDestination(defaultBridge, dexalotSubnet.chainListOrgId, true)).to.be.revertedWith(/AccessControl:/);

        await portfolioBridgeMain.grantRole(await portfolioBridgeMain.BRIDGE_ADMIN_ROLE(), owner.address);

        // do nothing for non-supported bridge
        await expect(portfolioBridgeMain.setUserPaysFeeForDestination(1, dexalotSubnet.chainListOrgId, true)).to.not.be.reverted;

        const userPaysFee = true;
        // succeed for owner
        await expect(portfolioBridgeMain.setUserPaysFeeForDestination(defaultBridge, dexalotSubnet.chainListOrgId, userPaysFee))
            .to.emit(portfolioBridgeMain, "UserPaysFeeForDestinationUpdated")
            .withArgs(defaultBridge, dexalotSubnet.chainListOrgId, userPaysFee);
        expect((await portfolioBridgeMain.userPaysFee(dexalotSubnet.chainListOrgId, 0))).to.be.equal(userPaysFee);
        debugLog("[PBM Test 14] userPaysFee set to:", userPaysFee);
    });

    it("Should have gas Swap Amount 1 and bridgeFee 0 for AVAX in PortfolioBridgeMain", async () => {
        let params = await portfolioMain.bridgeParams(AVAX);
        expect(params.gasSwapRatio).to.equal(Utils.toWei("0.01"));
        expect(params.fee).to.equal(0);
        expect(params.usedForGasSwap).to.equal(false); // always false in the mainnet

        // Fail for non-bridge admin
        await expect(portfolioBridgeMain.setBridgeParam(AVAX, Utils.toWei("0.3"), Utils.toWei("0"), true)).to.be.revertedWith(/AccessControl:/);
        // give BRIDGE_ADMIN to owner
        await portfolioBridgeMain.grantRole(await portfolioBridgeMain.BRIDGE_ADMIN_ROLE(), owner.address);

        await expect(portfolioBridgeMain.setBridgeParam(AVAX, Utils.toWei("0.3"), Utils.toWei("0"), true))
            .to.be.revertedWithCustomError(portfolioMain, "InvalidGasSwapRatio");
        await portfolioBridgeMain.setBridgeParam(AVAX, Utils.toWei("0.3"), Utils.toWei("0.1"), true);
        params = await portfolioMain.bridgeParams(AVAX);
        expect(params.gasSwapRatio).to.equal(Utils.toWei("0.1"));
        expect(params.fee).to.equal(Utils.toWei("0.3"));
        expect(params.usedForGasSwap).to.equal(false); // always false in the mainnet

        const minAmounts = await portfolioMain.getMinDepositAmounts();
        expect(minAmounts[0]).not.includes(ALOT);
        expect(minAmounts[0]).includes(AVAX);
        debugLog("[PBM Test 15] setBridgeParam verified -> fee:", params.fee.toString(), "gasSwapRatio:", params.gasSwapRatio.toString());
    });

    it("Should use sendXChainMessage correctly", async () => {
        const bridge0 = 0;            // BridgeProvider = 0 = LZ
        const bridge1 = 1;            // BridgeProvider = 1 = ICM
        const bridge3 = 3;            // BridgeProvider = 3 = does not exist

        const nonce = 0;
        const transaction1 = 1;       // transaction = 1 = DEPOSIT [main --> sub]
        const traderAddress = trader1.address;
        const trader = Utils.addressToBytes32(traderAddress);
        const symbol = AVAX;
        const quantity = Utils.toWei("10");
        const timestamp = BigNumber.from(await f.latestTime());

        const { cChain, dexalotSubnet } = f.getChains();

        let xfer1: any = {
            nonce,
            transaction: transaction1,
            trader,
            symbol,
            quantity,
            timestamp,
            customdata: Utils.emptyCustomData()
        };

        const defaultDestinationChainId = await portfolioBridgeMain.getDefaultDestinationChain();
        // Fail to enable AVAX for CCTRADE at Mainnet for destination (defaultDestinationChainId)
        await expect(portfolioBridgeMain.connect(trader1).enableXChainSwapDestination(symbol, defaultDestinationChainId, constants.HashZero)).to.be.revertedWith(/AccessControl:/);
        await expect(portfolioBridgeMain.connect(trader1).enableSupportedNative(defaultDestinationChainId, symbol)).to.be.revertedWith(/AccessControl:/);

        await portfolioBridgeMain.grantRole(await portfolioBridgeMain.BRIDGE_USER_ROLE(), owner.address);
        // fail paused contract
        await portfolioBridgeMain.pause();
        await expect(portfolioBridgeMain.sendXChainMessage(defaultDestinationChainId, bridge0, xfer1, traderAddress)).to.be.revertedWith("Pausable: paused");
        await portfolioBridgeMain.unpause();

        // fail for non-message sender role
        await expect(portfolioBridgeMain.connect(trader1).sendXChainMessage(defaultDestinationChainId, bridge0, xfer1, traderAddress)).to.be.revertedWith(/AccessControl:/);
        // fail for wrong BridgeProvider
        await expect(portfolioBridgeMain.sendXChainMessage(defaultDestinationChainId, bridge3, xfer1, traderAddress)).to.be.reverted;
        // fail for non cross-chain
        xfer1.transaction = 4; // not a cross-chain transaction
        await expect(portfolioBridgeMain.sendXChainMessage(defaultDestinationChainId, bridge0, xfer1, traderAddress))
            .to.be.revertedWithCustomError(portfolioBridgeMain, "InvalidTransactionType");
        // fail for symbol not allowed for CCTRADE
        xfer1.transaction = 11; // CCTRADE
        await expect(portfolioBridgeMain.sendXChainMessage(defaultDestinationChainId, bridge1, xfer1, traderAddress))
            .to.be.revertedWithCustomError(portfolioBridgeMain, "CrossChainSymbolNotSupported");

        xfer1.transaction = transaction1;
        // Enable AVAX for CCTRADE at Mainnet for destination (defaultDestinationChainId)
        await portfolioBridgeMain.enableXChainSwapDestination(symbol, defaultDestinationChainId, constants.HashZero);
        await portfolioBridgeMain.enableSupportedNative(defaultDestinationChainId, symbol);

        // succeed
        const tx = await portfolioBridgeMain.sendXChainMessage(defaultDestinationChainId, bridge0, xfer1, traderAddress);
        const receipt: any = await tx.wait();

        for (const log of receipt.events) {
            if (log.event !== "XChainXFerMessage") {
                continue;
            }
            expect(log.args.version).to.be.equal(3);
            expect(log.args.bridge).to.be.equal(bridge0);

            if (log.address == portfolioBridgeMain.address) {
                expect(log.args.remoteChainId).to.be.equal(dexalotSubnet.chainListOrgId);
                expect(log.args.msgDirection).to.be.equal(0); // 0 SENT 1 RECEIVED
                expect(log.args.xfer.timestamp).to.be.equal(timestamp);
            } else if (log.address == portfolioBridgeSub.address) { // Subnet event
                expect(log.args.remoteChainId).to.be.equal(cChain.chainListOrgId); // message from mainnet
                expect(log.args.msgDirection).to.be.equal(1); // 0 SENT 1 RECEIVED
                const txnBlock = await ethers.provider.getBlock(log.blockNumber);
                expect(log.args.xfer.timestamp).to.be.equal(txnBlock.timestamp);
            }

            expect(log.args.xfer.symbol).to.be.equal(symbol);
            expect(log.args.xfer.nonce).to.be.equal(1);
            expect(log.args.xfer.transaction).to.be.equal(transaction1);
            expect(log.args.xfer.trader).to.be.equal(trader);
            expect(log.args.xfer.quantity).to.be.equal(quantity);
            expect(log.args.xfer.customdata).to.be.equal(Utils.emptyCustomData());
        }
        debugLog("[PBM Test 16] sendXChainMessage verified -> outNonce:", (await portfolioBridgeMain.outNonce()).toString());

        // fail for unauthorized sender of lzSend
        await expect(portfolioBridgeMain.connect(trader1).sendXChainMessage(defaultDestinationChainId, bridge0, xfer1, traderAddress)).to.be.revertedWith(/AccessControl:/);

        // Revoke BRIDGE_USER_ROLE and fail for owner
        await portfolioBridgeMain.revokeRole(await portfolioBridgeMain.BRIDGE_USER_ROLE(), owner.address);
        await expect(portfolioBridgeMain.sendXChainMessage(defaultDestinationChainId, bridge0, xfer1, traderAddress)).to.be.revertedWith(/AccessControl:/);
    });

    it("Should refund native", async () => {
        const bridgeBalance = await ethers.provider.getBalance(portfolioBridgeMain.address);
        const userBalance = await owner.getBalance();

        // fail for non-owner
        await expect(portfolioBridgeMain.connect(trader1).refundNative()).to.be.revertedWith(/AccessControl:/);

        // succeed for owner
        const tx = await portfolioBridgeMain.refundNative();
        const receipt: any = await tx.wait();

        const userBalanceAfter = await owner.getBalance();
        expect(userBalanceAfter.add(receipt.gasUsed.mul(receipt.effectiveGasPrice)).sub(bridgeBalance)).to.equal(userBalance);
        debugLog("[PBM Test 17] refundNative swept:", bridgeBalance.toString(), "remaining:", (await ethers.provider.getBalance(portfolioBridgeMain.address)).toString());
    });

    it("Should not accept via fallback()", async function () {
        const ABI = ["function NOT_EXISTING_FUNCTION(address,uint256)"];
        const iface = new ethers.utils.Interface(ABI);
        const calldata = iface.encodeFunctionData("NOT_EXISTING_FUNCTION", [trader1.address, Utils.toWei("100")]);
        await expect(owner.sendTransaction({ to: portfolioBridgeMain.address, data: calldata }))
            .to.be.revertedWithCustomError(portfolioBridgeMain, "UnknownFunction");
        await expect(owner.sendTransaction({ to: portfolioBridgeMain.address, data: calldata, value: Utils.toWei("1") }))
            .to.be.revertedWithCustomError(portfolioBridgeMain, "UnknownFunction");
        debugLog("[PBM Test 18] UnknownFunction fallback guard verified");
    });

    it("Should fail if userPaysFee is true but user address is empty", async function () {
        const { dexalotSubnet } = f.getChains();
        const defaultBridge = 0;
        await portfolioBridgeMain.grantRole(await portfolioBridgeMain.BRIDGE_ADMIN_ROLE(), owner.address);
        await portfolioBridgeMain.grantRole(await portfolioBridgeMain.BRIDGE_USER_ROLE(), owner.address);

        const userPaysFee = true;
        await expect(portfolioBridgeMain.setUserPaysFeeForDestination(defaultBridge, dexalotSubnet.chainListOrgId, userPaysFee))
            .to.emit(portfolioBridgeMain, "UserPaysFeeForDestinationUpdated")
            .withArgs(defaultBridge, dexalotSubnet.chainListOrgId, userPaysFee);

        const nonce = 0;
        const transaction1 = 1; // transaction = 1 = DEPOSIT [main --> sub]
        const traderAddress = trader1.address;
        const trader = Utils.addressToBytes32(traderAddress);
        const symbol = AVAX;
        const quantity = Utils.toWei("10");
        const timestamp = BigNumber.from(await f.latestTime());

        const xfer1: any = {
            nonce,
            transaction: transaction1,
            trader,
            symbol,
            quantity,
            timestamp,
            customdata: Utils.emptyCustomData()
        };

        const defaultDestinationChainId = await portfolioBridgeMain.getDefaultDestinationChain();
        await expect(portfolioBridgeMain.sendXChainMessage(defaultDestinationChainId, defaultBridge, xfer1, ethers.constants.AddressZero))
            .to.be.revertedWithCustomError(portfolioBridgeMain, "UserFeePayerRequired");
        debugLog("[PBM Test 19] UserFeePayerRequired guard verified");
    });

    it("Should fail if userPaysFee is false, user address is set but unable to refund", async function () {
        const defaultBridge = 0;
        const nonce = 0;
        const transaction1 = 1; // transaction = 1 = DEPOSIT [main --> sub]
        const traderAddress = trader1.address;
        const trader = Utils.addressToBytes32(traderAddress);
        const symbol = AVAX;
        const quantity = Utils.toWei("10");
        const timestamp = BigNumber.from(await f.latestTime());

        const xfer1: any = {
            nonce,
            transaction: transaction1,
            trader,
            symbol,
            quantity,
            timestamp,
            customdata: Utils.emptyCustomData()
        };

        const defaultDestinationChainId = await portfolioBridgeMain.getDefaultDestinationChain();

        await expect(portfolioBridgeMain.sendXChainMessage(defaultDestinationChainId, defaultBridge, xfer1, mainnetRFQAvax.address)).to.be.revertedWith(/AccessControl:/);
        await portfolioBridgeMain.grantRole(await portfolioBridgeMain.BRIDGE_USER_ROLE(), owner.address);

        // fail to refund user with address of mainnetRFQAvax
        await expect(portfolioBridgeMain.sendXChainMessage(defaultDestinationChainId, defaultBridge, xfer1, mainnetRFQAvax.address, {value:1}))
            .to.be.revertedWithCustomError(portfolioBridgeMain, "FeeRefundFailed2");
        debugLog("[PBM Test 20] FeeRefundFailed guard verified");
    });

    it("Should deliver gas airdrop after withdrawal and emit GasAirdropFailed without reverting when recipient rejects ETH", async function () {
        const { dexalotSubnet } = f.getChains();
        const airdropAmount = Utils.toWei("0.05");
        await portfolioBridgeMain.setGasAirdrop(airdropAmount);
        expect(await portfolioBridgeMain.gasAirdrop()).to.equal(airdropAmount);

        await portfolioBridgeMain.grantRole(await portfolioBridgeMain.BRIDGE_PROVIDER_ROLE(), owner.address);

        // Deposit 10 AVAX so PortfolioMain has funds to settle native withdrawals
        await f.depositNative(portfolioMain, trader1, "10");

        // Add ERC-20 ALOT and fund PortfolioMain with 10 ALOT so ERC-20 withdrawal succeeds to a contract that rejects native ETH
        const alot = await f.deployMockToken("ALOT", 18);
        await f.addTokenToPortfolioMain(portfolioMain, alot, 0.5);
        await alot.mint(portfolioMain.address, Utils.toWei("10"));

        const encodeXFer = (traderAddr: string, symbolBytes32: string, nonce: number) => {
            const customdata = BigNumber.from("0x01" + "00".repeat(17)); // Options.GASAIRDROP = 0x01
            const timestamp = BigNumber.from(Math.floor(Date.now() / 1000));
            const txType = BigNumber.from(0); // Tx.WITHDRAW
            const msgType = BigNumber.from(0); // XChainMsgType.XFER
            const slot0 = customdata.shl(112)
                .or(timestamp.shl(80))
                .or(BigNumber.from(nonce).shl(16))
                .or(txType.shl(8))
                .or(msgType);
            return ethers.utils.defaultAbiCoder.encode(
                ["bytes32[4]"],
                [[
                    ethers.utils.hexZeroPad(slot0.toHexString(), 32),
                    Utils.addressToBytes32(traderAddr),
                    symbolBytes32,
                    ethers.utils.hexZeroPad(Utils.toWei("1").toHexString(), 32),
                ]]
            );
        };

        // 1. EOA recipient receives both 1 AVAX withdrawal and 0.05 AVAX gas airdrop
        const trader2BalBefore = await ethers.provider.getBalance(trader2.address);
        await portfolioBridgeMain.processPayload(0, dexalotSubnet.chainListOrgId, encodeXFer(trader2.address, AVAX, 1));
        const trader2BalAfter = await ethers.provider.getBalance(trader2.address);
        const trader2Delta = trader2BalAfter.sub(trader2BalBefore);
        debugLog("[PBM Test 21.1] EOA total received (1 AVAX + 0.05 airdrop):", trader2Delta.toString());
        expect(trader2Delta).to.equal(Utils.toWei("1").add(airdropAmount));

        // 2. Contract recipient without receive()/fallback() (e.g., mainnetRFQAvax) receives ERC-20 ALOT withdrawal,
        // while native GasAirdropFailed is emitted and bridge delivery succeeds
        const bridgeBalBefore = await ethers.provider.getBalance(portfolioBridgeMain.address);
        await expect(portfolioBridgeMain.processPayload(0, dexalotSubnet.chainListOrgId, encodeXFer(mainnetRFQAvax.address, ALOT, 2)))
            .to.emit(portfolioBridgeMain, "GasAirdropFailed")
            .withArgs(mainnetRFQAvax.address, airdropAmount);
        expect(await alot.balanceOf(mainnetRFQAvax.address)).to.equal(Utils.toWei("1"));
        const bridgeBalAfter = await ethers.provider.getBalance(portfolioBridgeMain.address);
        debugLog("[PBM Test 21.2] Bridge balance retained after GasAirdropFailed:", bridgeBalAfter.toString());
        expect(bridgeBalAfter).to.equal(bridgeBalBefore);

        // 3. Tight relayer gas (< 60,000 remaining at _processGasAirdrop): withdrawal still settles to EOA,
        // while GasAirdropFailed is emitted via the `gasleft() < 60000` guard (lines 714-715)
        await portfolioBridgeMain.setGasAirdrop(0);
        // Warm call + baseline gas measurement right up to line 710 (without airdrop execution)
        await portfolioBridgeMain.processPayload(0, dexalotSubnet.chainListOrgId, encodeXFer(trader2.address, AVAX, 3));
        const baseEst = await portfolioBridgeMain.estimateGas.processPayload(
            0,
            dexalotSubnet.chainListOrgId,
            encodeXFer(trader2.address, AVAX, 4)
        );

        await portfolioBridgeMain.setGasAirdrop(airdropAmount);

        let hitLowGasBranch = false;
        let nonce = 10;
        for (let extra = 2_000; extra <= 58_000; extra += 4_000) {
            nonce++;
            const t2Before = await ethers.provider.getBalance(trader2.address);
            try {
                const tx = await portfolioBridgeMain.processPayload(
                    0,
                    dexalotSubnet.chainListOrgId,
                    encodeXFer(trader2.address, AVAX, nonce),
                    { gasLimit: baseEst.add(extra) }
                );
                const rcpt = await tx.wait();
                const failedEv = rcpt.events?.find((e: any) => e.event === "GasAirdropFailed");
                if (failedEv) {
                    expect(failedEv.args.recipient).to.equal(trader2.address);
                    expect(failedEv.args.amount).to.equal(airdropAmount);
                    // trader2 received the 1 AVAX withdrawal ONLY (0 airdrop)
                    const t2After = await ethers.provider.getBalance(trader2.address);
                    expect(t2After.sub(t2Before)).to.equal(Utils.toWei("1"));
                    hitLowGasBranch = true;
                    break;
                }
            } catch {
                // Gas limit too tight to finish processXFerPayload + event under current VM/coverage instrumentation
            }
        }
        expect(hitLowGasBranch, "Expected gasleft() < 60000 branch in _processGasAirdrop").to.be.true;
    });
});
