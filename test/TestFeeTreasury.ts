/**
 * Integration tests for the fee treasury: FeeCollector -> BuybackVault -> AlotBurner.
 *
 * The Foundry suites (FeeCollector.t.sol, BuybackVault.t.sol, AlotBurner.t.sol) fuzz each contract
 * against a ledger mock. These exercise the same contracts against the real PortfolioSub, TradePairs
 * and PortfolioBridge, so they cover the wiring rather than the logic: that trading fees actually
 * land in the collector, that a contract can convert on the orderbook, and that a withdrawal reaches
 * the burner across the bridge.
 */

import Utils from './utils';
import * as f from "./MakeTestSuite";
import { expect } from "chai";
import { ethers } from "hardhat";
import { SignerWithAddress } from "@nomiclabs/hardhat-ethers/signers";
import {
    MockToken, OrderBooks, PortfolioMain, PortfolioSub, TradePairs, ExchangeSub,
    PortfolioSubHelper, FeeCollector, BuybackVault, AlotBurner,
} from "../typechain-types";

describe("Fee Treasury", () => {
    const WEEK = 7 * 24 * 3600;

    const ALOT = Utils.fromUtf8("ALOT");
    const AVAX = Utils.fromUtf8("AVAX");
    const QT = Utils.fromUtf8("QT");
    const quoteDecimals = 6;
    const baseDecimals = 18;
    const tradePairId = Utils.fromUtf8("AVAX/QT");

    let portfolio: PortfolioSub;
    let portfolioMain: PortfolioMain;
    let portfolioSubHelper: PortfolioSubHelper;
    let tradePairs: TradePairs;
    let exchange: ExchangeSub;
    let orderBooks: OrderBooks;
    let quoteToken: MockToken;
    let alot: MockToken;

    let feeCollector: FeeCollector;
    let buybackVault: BuybackVault;
    let alotBurner: AlotBurner;

    let owner: SignerWithAddress;
    let trader1: SignerWithAddress;
    let trader2: SignerWithAddress;
    let treasurySafe: SignerWithAddress;
    let other1: SignerWithAddress;

    const pair = {
        baseSymbol: AVAX, baseDecimals, baseDisplayDecimals: 3,
        quoteSymbol: QT, quoteDecimals, quoteDisplayDecimals: 2, tradePairId,
    };

    const balOf = async (who: string, sym: string) => (await portfolio.getBalance(who, sym)).total;
    // Advance to the next epoch and republish prices, which is what the keeper does: closeEpoch
    // rejects anything older than MAX_PRICE_AGE, so setPrices always runs alongside it
    const week = async () => {
        await ethers.provider.send("evm_increaseTime", [WEEK]);
        await ethers.provider.send("evm_mine", []);
        await f.setFeeCollectorPrices(feeCollector, [QT, AVAX, ALOT], ["1", "20", "0.15"]);
    };

    beforeEach(async () => {
        const acc = await f.getAccounts();
        owner = acc.owner; trader1 = acc.trader1; trader2 = acc.trader2;
        treasurySafe = acc.treasurySafe; other1 = acc.other1;

        const pc = await f.deployCompleteAvaxPortfolio(true);
        portfolio = pc.portfolioSub;
        portfolioMain = pc.portfolioMain;
        portfolioSubHelper = pc.portfolioSubHelper;
        alot = pc.alot;

        orderBooks = await f.deployOrderBooks();
        exchange = await f.deployExchangeSub(portfolio, orderBooks);
        tradePairs = await f.deployTradePairs(orderBooks, portfolio, exchange);
        quoteToken = await f.deployMockToken("QT", quoteDecimals);
        await f.addToken(portfolioMain, portfolio, quoteToken, 0.1, 0);
        await f.addTradePair(exchange, pair, { minTradeAmount: 10, maxTradeAmount: 100000, mode: 0 });

        ({ feeCollector, buybackVault, alotBurner } = pc);
        await f.setFeeCollectorPrices(feeCollector, [QT, AVAX, ALOT], ["1", "20", "0.15"], [QT, AVAX]);
        await f.wireBuybackVaultToTradePairs(buybackVault, tradePairs, other1.address);

        await quoteToken.mint(trader1.address, Utils.parseUnits('100000', quoteDecimals));
        await quoteToken.mint(trader2.address, Utils.parseUnits('100000', quoteDecimals));
        await alot.mint(trader1.address, Utils.parseUnits('10000', 18));
        await f.depositNative(portfolioMain, trader1, '3000');
        await f.depositNative(portfolioMain, trader2, '3000');
        await f.depositToken(portfolioMain, trader1, quoteToken, quoteDecimals, QT, '5000');
        await f.depositToken(portfolioMain, trader2, quoteToken, quoteDecimals, QT, '5000');
        await f.depositToken(portfolioMain, trader1, alot, 18, ALOT, '2000');
    });

    const fund = async (to: string) => {
        await portfolio.connect(trader1).transferToken(to, QT, Utils.parseUnits('100', quoteDecimals));
        await portfolio.connect(trader1).transferToken(to, AVAX, Utils.parseUnits('10', baseDecimals));
        await portfolio.connect(trader1).transferToken(to, ALOT, Utils.parseUnits('100', 18));
    };

    it("Should wire the collector as feeAddress with the roles it needs", async () => {
        expect(await portfolio.feeAddress()).to.equal(feeCollector.address);
        expect(await portfolio.hasRole(await portfolio.AUCTION_TRANSFER_ROLE(), feeCollector.address)).to.be.true;
        expect(await portfolioSubHelper.isAdminAccountForRates(feeCollector.address)).to.be.true;
        expect(await portfolioSubHelper.isAdminAccountForRates(buybackVault.address)).to.be.true;
        expect(await buybackVault.burner()).to.equal(alotBurner.address);
        expect(await feeCollector.buybackVault()).to.equal(buybackVault.address);
        expect(await feeCollector.treasury()).to.equal(treasurySafe.address);
    });

    it("Should route real trading fees to the collector", async () => {
        const before = await balOf(feeCollector.address, AVAX);
        const price = Utils.parseUnits('10', quoteDecimals);
        const quantity = Utils.parseUnits('10', baseDecimals);

        await tradePairs.connect(trader2).addNewOrder({
            clientOrderId: Utils.fromUtf8("mk1"), tradePairId, price, quantity,
            traderaddress: trader2.address, side: 1, type1: 1, type2: 0, stp: 3,
        });
        await tradePairs.connect(trader1).addNewOrder({
            clientOrderId: Utils.fromUtf8("tk1"), tradePairId, price, quantity,
            traderaddress: trader1.address, side: 0, type1: 1, type2: 0, stp: 3,
        });

        // taker receives base, so the taker fee is charged in AVAX and credited to feeAddress
        const accrued = (await balOf(feeCollector.address, AVAX)).sub(before);
        expect(accrued).to.equal(quantity.mul(30 * 10).div(100000)); // default taker rate 0.30%
    });

    it("Should fund opex in priority order and send the remainder to the buyback vault", async () => {
        await fund(feeCollector.address);
        const heldQT = await balOf(feeCollector.address, QT);
        const heldALOT = await balOf(feeCollector.address, ALOT);
        await feeCollector.setWeeklyOpexBudget(Utils.parseUnits('150', 18)); // $150
        await week();

        const rcpt = await (await feeCollector.closeEpoch()).wait();
        const closed = rcpt.events!.find((e: any) => e.event === "EpochClosed") as any;
        expect(closed.args.opexFunded).to.equal(Utils.parseUnits('150', 18));

        // QT is $100 and drawn first, then $50 of AVAX at $20 = 2.5 AVAX
        expect(await balOf(treasurySafe.address, QT)).to.equal(heldQT);
        expect(await balOf(treasurySafe.address, AVAX)).to.equal(Utils.parseUnits('2.5', baseDecimals));
        // The collector sends every remaining ALOT to the vault, but PortfolioSub's autoGas pushes up
        // to 1 ALOT into the recipient's gas tank the first time it receives ALOT, so the vault's
        // ledger balance ends up slightly below what was sent. Assert on the event for the amount
        // sent and allow for the tap on the balance, rather than assuming the two are equal.
        const alotRow = rcpt.events!.find((e: any) => e.event === "TokenSettled" && e.args.symbol === ALOT) as any;
        expect(alotRow.args.toBuyback).to.equal(heldALOT);
        expect(alotRow.args.toTreasury).to.equal(0);
        const vaultAlot = await balOf(buybackVault.address, ALOT);
        expect(vaultAlot).to.be.lte(alotRow.args.toBuyback);
        expect(alotRow.args.toBuyback.sub(vaultAlot)).to.be.lte(Utils.parseUnits('1', 18));

        for (const s of [QT, AVAX, ALOT]) {
            expect(await balOf(feeCollector.address, s)).to.equal(0);
        }
    });

    it("Should leave the buyback vault dormant in a lean epoch", async () => {
        await fund(feeCollector.address);
        await feeCollector.setWeeklyOpexBudget(Utils.parseUnits('100000', 18));
        await week();

        const rcpt = await (await feeCollector.closeEpoch()).wait();
        const closed = rcpt.events!.find((e: any) => e.event === "EpochClosed") as any;
        expect(closed.args.opexFunded).to.equal(closed.args.basketValue);
        expect(closed.args.shortfall).to.be.gt(0);
        for (const s of [QT, AVAX, ALOT]) {
            expect(await balOf(buybackVault.address, s)).to.equal(0);
        }
    });

    it("Should still sweep a token that is in auction", async () => {
        await fund(feeCollector.address);
        const heldQT = await balOf(feeCollector.address, QT);
        await portfolio.grantRole(await portfolio.EXECUTOR_ROLE(), owner.address);
        await portfolio.setAuctionMode(QT, 2);
        await week();

        await feeCollector.closeEpoch();
        expect(await balOf(feeCollector.address, QT)).to.equal(0);
        expect(await balOf(treasurySafe.address, QT)).to.equal(heldQT);
        // ordinary accounts remain frozen out
        await expect(portfolio.connect(trader1).transferToken(trader2.address, QT, 1))
            .to.be.revertedWithCustomError(portfolio, "AuctionNotFinalized");
    });

    it("Should let the buyback vault convert on TradePairs through the dispatcher", async () => {
        await portfolio.connect(trader1).transferToken(buybackVault.address, QT, Utils.parseUnits('500', quoteDecimals));
        const price = Utils.parseUnits('10', quoteDecimals);
        const quantity = Utils.parseUnits('10', baseDecimals);

        const data = tradePairs.interface.encodeFunctionData("addNewOrder", [{
            clientOrderId: Utils.fromUtf8("bb1"), tradePairId, price, quantity,
            traderaddress: buybackVault.address, side: 0, type1: 1, type2: 0, stp: 3,
        }]);
        // only the converter may forward
        await expect(owner.sendTransaction({ to: buybackVault.address, data, gasLimit: 3000000 })).to.be.reverted;
        await other1.sendTransaction({ to: buybackVault.address, data, gasLimit: 3000000 });

        // the order reserved the vault's funds, so TradePairs saw the vault as the trader
        expect((await portfolio.getBalance(buybackVault.address, QT)).available)
            .to.equal(Utils.parseUnits('400', quoteDecimals));

        await tradePairs.connect(trader2).addNewOrder({
            clientOrderId: Utils.fromUtf8("t2s"), tradePairId, price, quantity,
            traderaddress: trader2.address, side: 1, type1: 1, type2: 0, stp: 3,
        });
        expect(await balOf(buybackVault.address, AVAX)).to.be.gt(0);
    });

    it("Should not allow the dispatcher to forward a value moving selector", async () => {
        // whitelisting is admin controlled, but the selector must never be added: it would let the
        // converter move the vault's balance anywhere, since the dispatcher cannot constrain arguments
        const transferSel = portfolio.interface.getSighash("transferToken(address,bytes32,uint256)");
        expect(await buybackVault.whitelistedFunctions(transferSel)).to.equal(ethers.constants.AddressZero);
        await expect(other1.sendTransaction({
            to: buybackVault.address,
            // cast: typechain types the overloaded encodeFunctionData narrowly
            data: (portfolio.interface as any).encodeFunctionData("transferToken(address,bytes32,uint256)",
                [other1.address, QT, 1]),
            gasLimit: 1000000,
        })).to.be.revertedWith("BV-FSNW-01");
    });

    it("Should bridge ALOT to the burner, never assuming the amount arriving equals the amount sent", async () => {
        await portfolio.connect(trader1).transferToken(buybackVault.address, ALOT, Utils.parseUnits('500', 18));
        await buybackVault.grantRole(await buybackVault.TREASURER_ROLE(), owner.address);

        const before = await alot.balanceOf(alotBurner.address);
        const rcpt = await (await buybackVault.burnAlot(Utils.parseUnits('100', 18))).wait();
        const ev = rcpt.events!.find((e: any) => e.event === "BurnCommitted") as any;
        const arrived = (await alot.balanceOf(alotBurner.address)).sub(before);

        expect(ev.args.amount).to.equal(Utils.parseUnits('100', 18));
        expect(arrived).to.be.gt(0);
        expect(arrived).to.be.lte(ev.args.amount); // bridge fees are deducted in transit
    });

    it("Should destroy real supply once ALOT reaches the burner", async () => {
        // pc.alot is a MockToken so it cannot burn. On Avalanche the burner holds the real
        // DexalotToken, which is ERC20Burnable, so use that here.
        const dexalotToken = await f.deployDexalotToken();
        const burner = await f.deployAlotBurner(dexalotToken.address);

        await expect(burner.burn()).to.be.revertedWith("AB-ZBAL-01");
        await dexalotToken.transfer(burner.address, Utils.parseUnits('1000', 18));
        const supplyBefore = await dexalotToken.totalSupply();

        await burner.connect(trader1).burn(); // permissionless
        expect(await dexalotToken.totalSupply()).to.equal(supplyBefore.sub(Utils.parseUnits('1000', 18)));
        expect(await dexalotToken.balanceOf(burner.address)).to.equal(0);
        expect(await burner.totalBurned()).to.equal(Utils.parseUnits('1000', 18));
    });
});
